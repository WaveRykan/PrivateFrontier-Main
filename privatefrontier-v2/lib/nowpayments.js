// NOWPayments (nowpayments.io) crypto payments: Bitcoin, USDT on Ethereum (ERC-20), and SOL, USDC
// and USDT on Solana. The only
// cryptocurrency payment provider (owner decision, October 2026: it replaced Plisio).
//
// Built from NOWPayments' published API documentation (the "NOWPayments API" Postman collection,
// read October 2026): "Create invoice" (POST /v1/invoice), "Get payment status"
// (GET /v1/payment/:payment_id), "Get the minimum payment amount" (GET /v1/min-amount), the
// Instant Payment Notifications section (x-nowpayments-sig) and "Repeated Deposits and
// Wrong-Asset Deposits". Every API call sends the API key in the x-api-key header, only ever from
// the server. TokenBlox never calls payouts, conversions, custody or the JWT login (no dashboard
// password is stored anywhere).
//
// Switched off until the owner sets, in the server environment (never in code or GitHub):
//   NOWPAYMENTS_API_KEY        the API key (NOWPayments → Settings → Payments → API keys)
//   NOWPAYMENTS_IPN_SECRET     the IPN secret key (Settings → Payments → Instant payment notifications)
//   NOWPAYMENTS_PUBLIC         "1" makes NOWPayments a live payment provider for players. Players
//                              still buy only while Token sales are switched on in Admin → Finance
//                              and their country allows it. Leave it off until NOWPayments has
//                              confirmed in writing that it approves TokenBlox's business.
//   NOWPAYMENTS_OWNER_TEST     "1" keeps the owner-only live test: the owner (alone) can pay while
//                              Token sales are closed (ownerBypass). Optional.
//   NOWPAYMENTS_BTC_ADDRESS    the Bitcoin payout wallet set in NOWPayments (public address)
//   NOWPAYMENTS_USDT_ADDRESS   the USDT ERC-20 payout wallet set in NOWPayments (public address)
//   NOWPAYMENTS_SOL_ADDRESS, NOWPAYMENTS_USDC_SOL_ADDRESS, NOWPAYMENTS_USDT_SOL_ADDRESS
//                              the Solana payout wallet set in NOWPayments for SOL, USDC (Solana) and
//                              USDT (Solana), normally the same public address; or set only
//                              NOWPAYMENTS_SOLANA_ADDRESS for all three (see WALLET_VARS)
//   PUBLIC_URL                 https://tokenblox.site (already used elsewhere)
// A coin is offered only while its payout wallet is set.
// Optional: NOWPAYMENTS_IPN_IPS (comma list; when set, notifications from other addresses are
// refused; NOWPayments sends its list on request). NOWPAYMENTS_API_BASE is for tests only and is
// ignored in production.
//
// Custody is off in NOWPayments: each payment is forwarded to the payout wallet of its coin. So
// nothing is ever held at NOWPayments, and there is no NOWPayments balance to read.
//
// How a payment is trusted. The notification (IPN) is signed (HMAC-SHA512 with the IPN secret
// over the key-sorted JSON body, header x-nowpayments-sig), but it is still only a hint: it is
// checked and recorded, never credited from. The payout job (sync, never a POST handler) asks
// NOWPayments' API for the payment and credits the order once, and only when all of these hold:
//   - the payment names this order (order_id) and the invoice TokenBlox created for it,
//   - the price is the order's exact total in USD and the coin is the one the buyer chose,
//   - its status is finished (the money reached TokenBlox's payout wallet),
//   - the amount actually paid is at least the amount asked (compared exactly, in coin units),
//   - it is not a repeated deposit (parent_payment_id is empty).
// NOWPayments' own underpayment tolerance is never trusted (the amount check above refuses it).
// Tokens are credited through payments.applyVerified (event id nowpayments:<payment id>:paid), so
// a repeated notification, a replay or a second job run can never credit twice. Coming back to the
// website proves nothing and credits nothing.
//
// Settlement. A credited payment counts as settled business money (provider:nowpayments:settled)
// once its payout transaction (payout_hash) is checked on the blockchain: it pays at least what
// NOWPayments reported forwarding (outcome_amount) to TokenBlox's payout wallet of that coin, with
// enough confirmations (USDT: ETH_RPC_URL [and ETH_RPC_URL_2], 12+; Bitcoin: BTC_API_URL and
// BTC_API_URL_2, 3+; Solana: SOL_RPC_URL (Helius), finalized, exact token mint, see
// lib/solCheck.js). When those checks are not set up, the owner confirms the payment arrived in
// the wallet by hand (Admin → Finance → NOWPayments). Tokens become usable as usual: at once when
// business funds cover them, otherwise after settlement plus the clearing window.
const crypto = require('crypto');

// The five payment options (owner decision, October 2026), each one coin on one network. `code` is
// NOWPayments' API currency code (checked against NOWPayments' public currency list, October 2026);
// `chain` picks the blockchain check; `mint` is the only Solana token mint that counts. A coin is
// offered only while its payout wallet is set (walletAddress): without one NOWPayments would
// convert the payment into another coin and send it to another wallet. `USDT` stays the id of
// USDT on Ethereum (earlier orders use it).
const COINS = [
  { id: 'BTC', code: 'btc', unit: 'BTC', label: 'Bitcoin (BTC)', symbol: '₿', network: 'Bitcoin network', chain: 'btc', decimals: 8 },
  { id: 'USDT', code: 'usdterc20', unit: 'USDT', label: 'Tether (USDT) on Ethereum', symbol: '₮', network: 'Ethereum network (ERC-20)', chain: 'eth', decimals: 6 },
  { id: 'SOL', code: 'sol', unit: 'SOL', label: 'Solana (SOL)', symbol: '◎', network: 'Solana network', chain: 'sol', decimals: 9, mint: null },
  { id: 'USDC_SOL', code: 'usdcsol', unit: 'USDC', label: 'USD Coin (USDC) on Solana', symbol: '$', network: 'Solana network (SPL token)', chain: 'sol', decimals: 6, mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' },
  { id: 'USDT_SOL', code: 'usdtsol', unit: 'USDT', label: 'Tether (USDT) on Solana', symbol: '₮', network: 'Solana network (SPL token)', chain: 'sol', decimals: 6, mint: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB' }
];
const WAITING = ['waiting', 'confirming', 'confirmed', 'sending'];
const FAILED = ['failed', 'expired'];
const STATUSES = [...WAITING, 'partially_paid', 'finished', 'refunded', ...FAILED];
const POLL_MS = 2 * 60000;
// A retry of the same purchase reuses the invoice for an hour; after that a new order is made.
const REUSE_MS = 60 * 60000;
// An order whose invoice is a day old with no payment still under way ends as failed. A payment
// for it that NOWPayments confirms later is still checked and credited once (it was fixed-rate).
const FAIL_AFTER_MS = 24 * 3600000;
// NOWPayments ends an unpaid payment after 7 days; a payment still unfinished after that is the
// owner's to check.
const STALE_MS = 7 * 86400000;
const MIN_TTL_MS = 30 * 60000;

const on = (v) => /^(1|true|yes)$/i.test(String(v || '').trim());
function config() {
  const env = process.env;
  const prod = env.NODE_ENV === 'production';
  return {
    apiKey: String(env.NOWPAYMENTS_API_KEY || '').trim(),
    ipnSecret: String(env.NOWPAYMENTS_IPN_SECRET || '').trim(),
    // Production only ever talks to NOWPayments' own https host.
    apiBase: (prod ? '' : String(env.NOWPAYMENTS_API_BASE || '')).trim().replace(/\/+$/, '') || 'https://api.nowpayments.io/v1',
    ownerTest: on(env.NOWPAYMENTS_OWNER_TEST),
    public: on(env.NOWPAYMENTS_PUBLIC),
    publicUrl: String(env.PUBLIC_URL || env.PRIVATEFRONTIER_URL || '').replace(/\/+$/, ''),
    ipnIps: String(env.NOWPAYMENTS_IPN_IPS || '').split(',').map((s) => s.trim()).filter(Boolean)
  };
}
// Credentials and an address NOWPayments can call back. Production needs https.
function configured() {
  const c = config();
  const urlOk = process.env.NODE_ENV === 'production' ? /^https:\/\//.test(c.publicUrl) : /^https?:\/\//.test(c.publicUrl);
  return c.apiKey.length >= 16 && c.ipnSecret.length >= 16 && urlOk;
}
// On for players (NOWPAYMENTS_PUBLIC) or for the owner's live test (NOWPAYMENTS_OWNER_TEST).
function enabled() { const c = config(); return configured() && (c.public || c.ownerTest); }
// A live provider for the launch checklists (Token sales, real money): only in public mode.
function live() { return configured() && config().public; }
const paused = (db) => { try { return Boolean(require('./financeAdmin').settings(db).emergencyPause); } catch { return true; } };
// Who may pay with NOWPayments. Tokens: every player in public mode (Token sales, countries and the
// payment hold are checked as for any provider), else the owner alone in the live test. A
// business deposit (kind 'capital'): the owner alone. Never while money is paused.
function allowedFor(db, user, kind = 'tokens') {
  if (!user || !enabled() || paused(db)) return false;
  const owner = require('./roles').isOwner(user);
  if (kind === 'capital') return owner;
  return config().public || owner;
}
// The owner's live test may buy Tokens while Token sales are closed to players.
function ownerBypass(db, user) {
  return Boolean(user) && configured() && config().ownerTest && !paused(db) && !require('./financeAdmin').windDownOn(db) && require('./roles').isOwner(user);
}
function coin(id) { return COINS.find((c) => c.id === String(id || '').toUpperCase()) || null; }
const coinByCode = (code) => COINS.find((c) => c.code === String(code || '').toLowerCase()) || null;

// TokenBlox's payout wallets (public addresses, from the environment; never a private key). Each
// coin reads the first of its variables that is set:
//   BTC        NOWPAYMENTS_BTC_ADDRESS
//   USDT       NOWPAYMENTS_USDT_ADDRESS (USDT on Ethereum, ERC-20)
//   SOL        NOWPAYMENTS_SOL_ADDRESS, else NOWPAYMENTS_SOLANA_ADDRESS
//   USDC_SOL   NOWPAYMENTS_USDC_SOL_ADDRESS, else NOWPAYMENTS_SOLANA_ADDRESS
//   USDT_SOL   NOWPAYMENTS_USDT_SOL_ADDRESS, else NOWPAYMENTS_SOLANA_ADDRESS
// One Solana wallet holds SOL and its tokens, so the three Solana coins normally use the same
// address (set the three per-coin variables to it, or only NOWPAYMENTS_SOLANA_ADDRESS). Each must
// be the address entered for that coin in NOWPayments → Payment settings → Payout wallets.
const WALLET_VARS = {
  BTC: ['NOWPAYMENTS_BTC_ADDRESS'],
  USDT: ['NOWPAYMENTS_USDT_ADDRESS'],
  SOL: ['NOWPAYMENTS_SOL_ADDRESS', 'NOWPAYMENTS_SOLANA_ADDRESS'],
  USDC_SOL: ['NOWPAYMENTS_USDC_SOL_ADDRESS', 'NOWPAYMENTS_SOLANA_ADDRESS'],
  USDT_SOL: ['NOWPAYMENTS_USDT_SOL_ADDRESS', 'NOWPAYMENTS_SOLANA_ADDRESS']
};
const CHAIN_NAME = { btc: 'Bitcoin mainnet', eth: 'Ethereum', sol: 'Solana wallet' };
// Which variable a coin reads, and its raw value ('' / null when none is set).
function walletSource(id) {
  const k = coin(id);
  for (const name of (k && WALLET_VARS[k.id]) || []) { const v = String(process.env[name] || '').trim(); if (v) return { name, value: v }; }
  return null;
}
function chainProblem(chain, a) {
  if (chain === 'btc') return require('./btc').addressProblem(a);
  if (chain === 'eth') return require('./eth').addressProblem(a);
  if (chain === 'sol') return require('./sol').addressProblem(a);
  return 'unknown network';
}
// The payout wallet of a coin, or '' when unset or invalid.
function walletAddress(id) {
  const k = coin(id), src = walletSource(id);
  if (!k || !src || chainProblem(k.chain, src.value)) return '';
  if (k.chain === 'btc') return require('./btc').normalize(src.value);
  if (k.chain === 'eth') return src.value.toLowerCase();
  return src.value;
}
// The coins that can be offered now (their payout wallet is set and valid).
function availableCoins() { return COINS.filter((k) => walletAddress(k.id)); }
// Per coin, for Admin → Finance: the variable read, the address, and what is wrong.
function walletReport() {
  return COINS.map((k) => {
    const src = walletSource(k.id);
    const problem = !src ? 'not set (' + WALLET_VARS[k.id].join(' or ') + ')' : chainProblem(k.chain, src.value) ? src.name + ' is not a valid ' + CHAIN_NAME[k.chain] + ' address (' + chainProblem(k.chain, src.value) + ')' : '';
    return { id: k.id, label: k.label, network: k.network, variable: src?.name || null, address: problem ? '' : walletAddress(k.id), problem };
  });
}
function walletProblem() {
  const report = walletReport(), out = report.filter((r) => r.variable && r.problem).map((r) => r.problem + '.');
  const sol = [...new Set(report.filter((r) => coin(r.id).chain === 'sol' && r.address).map((r) => r.address))];
  if (sol.length > 1) out.push('The Solana coins use different payout addresses; that works, but check each matches its coin in NOWPayments.');
  if (!out.length && !availableCoins().length) out.push('No payout wallet is set (' + [...new Set(Object.values(WALLET_VARS).flat())].join(', ') + ').');
  return out.join(' ');
}
const sameHash = (k, a, b) => (k.chain === 'sol' ? String(a || '') === String(b || '') : String(a || '').toLowerCase() === String(b || '').toLowerCase());
// A transaction id in the coin's chain format: Bitcoin 64 hex, Ethereum 0x + 64 hex, Solana a
// base58 signature.
function txidOk(k, tx) { return k?.chain === 'btc' ? /^[0-9a-fA-F]{64}$/.test(tx) : k?.chain === 'eth' ? /^0x[0-9a-fA-F]{64}$/.test(tx) : k?.chain === 'sol' ? require('./sol').signatureOk(tx) : false; }
const txidHelp = (k) => (k?.chain === 'btc' ? 'the Bitcoin transaction id (64 characters)' : k?.chain === 'sol' ? 'the Solana transaction signature' : 'the transaction hash (0x and 64 characters)');
const txidKeep = (k, tx) => (k?.chain === 'sol' ? tx : tx.toLowerCase());

// ---------------- amounts (exact, no floating point) ----------------
const usdText = (cents) => (Number(cents) / 100).toFixed(2);
// A JSON number as the decimal text it was written as. JSON.parse with a reviver keeps the source
// text where Node supports it (22+); otherwise the number's own text, with an exponent expanded.
function decimalText(v) {
  if (v === null || v === undefined) return null;
  let s = String(v).trim();
  const m = /^(\d+)(?:\.(\d+))?e([+-]?\d+)$/i.exec(s);
  if (m) {
    const digits = m[1] + (m[2] || ''), exp = Number(m[3]) - (m[2] || '').length;
    if (!Number.isInteger(exp) || Math.abs(exp) > 40) return null;
    s = exp >= 0 ? digits + '0'.repeat(exp) : (digits.length > -exp ? digits.slice(0, exp) + '.' + digits.slice(exp) : '0.' + '0'.repeat(-exp - digits.length) + digits);
  }
  return /^\d+(\.\d+)?$/.test(s) ? s : null;
}
function units(v) {
  const s = decimalText(v);
  if (s === null) return null;
  const [i, f = ''] = s.split('.');
  return BigInt(i + (f + '0'.repeat(18)).slice(0, 18));
}
function unitsText(u) {
  const s = u.toString().padStart(19, '0'), f = s.slice(-18).replace(/0+$/, '');
  return s.slice(0, -18) + (f ? '.' + f : '');
}
const toCents = (v) => { const s = decimalText(v); if (s === null) return NaN; const [i, f = ''] = s.split('.'); if (f.replace(/0+$/, '').length > 2) return NaN; return Number(i) * 100 + Number((f + '00').slice(0, 2)); };
// JSON with every number kept as its exact text (for amounts); signatures use JSON.parse as is.
function parseExact(raw) {
  return JSON.parse(raw, function reviver(k, v, ctx) { if (typeof v !== 'number') return v; const src = ctx && typeof ctx.source === 'string' ? ctx.source : String(v); return decimalText(src) ?? src; });
}

// ---------------- the API ----------------
async function call(method, pathname, { query = null, body = null, fetchImpl = globalThis.fetch, timeoutMs = 15000 } = {}) {
  const c = config();
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(c.apiBase + pathname + (query ? '?' + new URLSearchParams(query).toString() : ''), { method, signal: ctrl.signal, headers: { 'x-api-key': c.apiKey, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await res.text();
    let json = null; try { json = parseExact(text); } catch {}
    return { status: res.status, json };
  } finally { clearTimeout(timer); }
}
// NOWPayments' error text, never including the key.
const apiError = (r) => { const key = config().apiKey; let t = String(r?.json?.message || r?.json?.code || ('HTTP ' + r?.status)); if (key) t = t.split(key).join('…'); return t.replace(/[\u0000-\u001f]/g, ' ').slice(0, 200); };

function ipnUrl() { return config().publicUrl + '/api/payments/webhook/nowpayments'; }
// NOWPayments writes booleans as true or "True"/"true" depending on the endpoint.
const isTrue = (v) => v === true || /^true$/i.test(String(v ?? ''));
// The invoice for an order: the order's exact USD total, payable only in the chosen coin at a
// fixed rate (the coin amount is locked, so a price move never makes the buyer underpay), with
// every fee paid by the buyer (owner decision, October 2026: customers always pay all crypto
// payment fees). NOWPayments' "fee paid by user" (is_fee_paid_by_user) adds its service fee and
// the network fees to the amount the buyer sends, so the price itself reaches TokenBlox; it always
// uses a fixed rate. Numbered with the order id and calling back to TokenBlox. Every return address
// leads to the order page, which only shows what the server knows.
function invoiceParams(order) {
  const c = config(), k = coin(order.cryptoCoin);
  const page = c.publicUrl + '/wallet/orders/' + order.id;
  return {
    price_amount: Number(usdText(order.totalCents || order.priceCents)),
    price_currency: 'usd',
    pay_currency: k.code,
    order_id: order.id,
    order_description: order.kind === 'capital' ? 'TokenBlox business deposit ' + order.id : 'TokenBlox ' + (Number(order.tokens) / 100) + ' Tokens, order ' + order.id,
    ipn_callback_url: ipnUrl(),
    success_url: page,
    cancel_url: page,
    partially_paid_url: page,
    is_fixed_rate: true,
    is_fee_paid_by_user: true
  };
}
// Creates the invoice. Returns { record, invoiceUrl } or { error }.
async function createInvoice(order, user, opts = {}) {
  if (!enabled()) return { error: 'NOWPayments is not switched on.' };
  const k = coin(order.cryptoCoin);
  if (!k) return { error: 'The order has no coin.' };
  // Without TokenBlox's payout wallet for this coin NOWPayments would convert the payment and send it elsewhere.
  if (!walletAddress(k.id)) return { error: k.label + ' is not available right now.' };
  let r;
  try { r = await call('POST', '/invoice', { body: invoiceParams(order), ...opts }); } catch (e) { return { error: 'NOWPayments did not answer (' + (e.name === 'AbortError' ? 'timeout' : String(e.message || e).slice(0, 80)) + ').' }; }
  const d = r.json || {};
  const invoiceId = String(d.id ?? ''), invoiceUrl = String(d.invoice_url || '');
  if (r.status < 200 || r.status > 299 || !/^\d{1,20}$/.test(invoiceId) || !/^https:\/\/([a-z0-9-]+\.)*nowpayments\.io\//.test(invoiceUrl)) return { error: 'NOWPayments refused the invoice (' + r.status + '): ' + apiError(r), belowMinimum: minimumRefusal(r) };
  // The answer must be for this order, price and coin.
  if (d.order_id !== undefined && d.order_id !== null && String(d.order_id) !== order.id) return { error: 'NOWPayments answered for another order.' };
  if (d.pay_currency && String(d.pay_currency).toLowerCase() !== k.code) return { error: 'NOWPayments answered with another coin.' };
  const nowMs = opts.nowMs || Date.now();
  // The buyer must pay every fee. TokenBlox asks for it on every invoice (is_fee_paid_by_user: true).
  // NOWPayments' live answer usually leaves the setting out (its own example answer does too), so a
  // missing value is not a refusal: every payment is checked again (holdWhy: the amount asked must be
  // above the price in the coin, and a payment NOWPayments reports without fees paid by the buyer is
  // held, never credited). An answer that names the setting must say true; one that says false (or
  // anything else) is refused before the buyer sees a payment page. The same for the fixed rate.
  const named = (v) => v !== undefined && v !== null;
  if (named(d.is_fee_paid_by_user) && !isTrue(d.is_fee_paid_by_user)) return { error: 'NOWPayments made this invoice without the buyer paying the fees (is_fee_paid_by_user ' + JSON.stringify(d.is_fee_paid_by_user).slice(0, 20) + '), so it was not used. Nothing was charged.' };
  if (named(d.is_fixed_rate) && !isTrue(d.is_fixed_rate)) return { error: 'NOWPayments did not keep the fixed rate for this invoice, so it was not used. Nothing was charged.' };
  const record = { invoiceId, invoiceUrl, coin: k.id, payCurrency: k.code, network: k.network, fixedRate: true, feePaidByUser: true, feeSettingEchoed: named(d.is_fee_paid_by_user), createdAt: new Date(nowMs).toISOString(), reuseUntil: new Date(nowMs + REUSE_MS).toISOString(), payments: [] };
  // The price in the coin without any fee (NOWPayments' estimate, GET /v1/estimate): shown to the
  // buyer before paying, and what TokenBlox must receive once the buyer has paid the fees.
  record.estimate = await estimate(order, k, opts);
  return { record, invoiceUrl };
}
// NOWPayments' estimate of the order total in the coin, excluding every fee, or null.
async function estimate(order, k, opts = {}) {
  try {
    const r = await call('GET', '/estimate', { query: { amount: usdText(order.totalCents || order.priceCents), currency_from: 'usd', currency_to: k.code }, ...opts });
    const amount = units(r.json?.estimated_amount);
    if (r.status !== 200 || amount === null || amount <= 0n || String(r.json?.currency_to || k.code).toLowerCase() !== k.code) return null;
    return { amount: unitsText(amount), at: new Date(opts.nowMs || Date.now()).toISOString() };
  } catch { return null; }
}
// The price in the coin, without fees, that a payment is checked against (feeOf). NOWPayments
// freezes the exchange rate when the payment is created on its page (fixed rate, frozen 10
// minutes) but its API does not report that locked, fee-free amount for invoice payments: only the
// total asked (fees included) and what it forwarded. So TokenBlox takes NOWPayments' own estimate
// when the invoice is made and again each time the buyer is sent to NOWPayments' page, seconds
// before the payment and its rate are created, and checks each payment against the estimate taken
// last before that payment was created (else the first one after; a few seconds of clock difference
// allowed). A price move between opening the order page and paying no longer looks like a
// shortfall. The check itself stays strict (owner decision): no tolerance.
const MAX_ESTIMATES = 20;
function priceReference(order, api) {
  const n = order?.nowpayments || {};
  const refs = [n.estimate ? { ...n.estimate, source: 'invoice' } : null, ...(Array.isArray(n.estimates) ? n.estimates.map((e) => ({ ...e, source: 'checkout' })) : [])]
    .filter((e) => e && units(e.amount) !== null && units(e.amount) > 0n)
    .map((e) => ({ ...e, t: Date.parse(e.at) || 0 })) // an estimate without a time counts as the earliest
    .sort((a, b) => a.t - b.t);
  if (!refs.length) return null;
  const created = Date.parse(api?.created_at);
  const ref = Number.isFinite(created) ? [...refs].reverse().find((e) => e.t <= created + 5000) || refs[0] : refs[refs.length - 1];
  return { amount: units(ref.amount), at: ref.at, source: ref.source };
}
// NOWPayments' estimate right before the buyer goes to its page (a GET; never blocks the checkout).
async function checkoutEstimate(order, opts = {}) { const k = coin(order.cryptoCoin); return k ? estimate(order, k, { timeoutMs: 5000, ...opts }) : null; }
function addEstimate(order, e) {
  if (!e || !order?.nowpayments) return;
  const n = order.nowpayments;
  n.estimates = [...(Array.isArray(n.estimates) ? n.estimates : []), { amount: e.amount, at: e.at }].slice(-MAX_ESTIMATES);
}
// When the newest estimate was taken (ms), or 0.
function lastEstimateAt(order) { const n = order?.nowpayments || {}; return Math.max(0, ...[n.estimate, ...(Array.isArray(n.estimates) ? n.estimates : [])].filter(Boolean).map((e) => Date.parse(e.at) || 0)); }

// The order's payment page while a retry may still go back to it; null when there is none. Once
// money is on its way for the order (a payment beyond "waiting", or one under review), the page is
// not offered again: a new purchase gets a new order.
const REOPENABLE = ['waiting', 'expired', 'failed'];
function openInvoice(order, nowMs = Date.now()) {
  const n = order.nowpayments;
  if (!n?.invoiceUrl || order.status !== 'created' || n.creditedPaymentId) return null;
  if (paymentsOf(order).some((p) => p.review || (p.status && !REOPENABLE.includes(p.status)))) return null;
  return Date.parse(n.reuseUntil || 0) > nowMs ? n.invoiceUrl : null;
}
// The invoice page's address as NOWPayments serves it without a redirect. NOWPayments returns
// https://nowpayments.io/payment/?iid=…, and that address answers 301 to
// http://nowpayments.io/payment?iid=… (plain http, then back to https). Browsers apply the checkout
// form's form-action (https://nowpayments.io) to every redirect after the form is sent, so they
// refused that http step and the page never opened ("Your browser did not open the secure payment
// page"). The same address without the trailing slash answers 200 directly. Only NOWPayments'
// https addresses are changed; the stored invoice address stays as NOWPayments gave it.
function pageUrl(invoiceUrl) {
  try {
    const u = new URL(invoiceUrl);
    if (u.protocol !== 'https:' || !/(^|\.)nowpayments\.io$/.test(u.hostname) || u.pathname === '/' || !u.pathname.endsWith('/')) return invoiceUrl;
    u.pathname = u.pathname.replace(/\/+$/, '');
    return u.toString();
  } catch { return invoiceUrl; }
}
async function getPayment(paymentId, opts) {
  const r = await call('GET', '/payment/' + encodeURIComponent(paymentId), opts);
  return r.status === 200 && r.json && typeof r.json === 'object' && !Array.isArray(r.json) ? r.json : null;
}

// NOWPayments' minimum for a coin, in USD cents (fixed rate, fee paid by the buyer), kept in
// memory for 30 minutes. Read on a GET or by the payout job, never in a POST.
const minCache = new Map();
async function refreshMinimum(id, opts = {}) {
  const k = coin(id); if (!k) return null;
  const r = await call('GET', '/min-amount', { query: { currency_from: k.code, currency_to: k.code, fiat_equivalent: 'usd', is_fixed_rate: 'true', is_fee_paid_by_user: 'true' }, ...opts });
  const fiat = units(r.json?.fiat_equivalent);
  if (r.status !== 200 || fiat === null) return null;
  // Rounded up to the cent.
  const cents = Number((fiat * 100n + 10n ** 18n - 1n) / 10n ** 18n);
  minCache.set(k.id, { cents, at: opts.nowMs || Date.now() });
  return cents;
}
function knownMinimum(id, nowMs = Date.now()) { const m = minCache.get(String(id || '').toUpperCase()); return m && nowMs - m.at < MIN_TTL_MS ? m.cents : null; }
function setMinimumForTests(id, cents, at = Date.now()) { if (process.env.NODE_ENV === 'production') return; if (cents === null) minCache.delete(id); else minCache.set(id, { cents, at }); }
// NOWPayments refused to make a payment because the amount is under its minimum for the coin
// (AMOUNT_MINIMAL_ERROR, "… is less than minimal"): no invoice exists and nothing can be paid.
function minimumRefusal(r) {
  const t = String(r?.json?.code || '') + ' ' + String(r?.json?.message || '');
  return r?.status >= 400 && r.status < 500 && /AMOUNT_MINIMAL|less than minimal|too small|below (the )?minim/i.test(t);
}
function belowMinimum(order, cents) { return cents !== null && Number(order.totalCents || order.priceCents) < cents; }
// Short, for the Wallet pop-up: no payment was started.
const minimumText = (k, cents) => (cents === null || cents === undefined ? 'This package is below NOWPayments\' minimum for ' + k.label + '.' : k.label + ' needs at least about $' + usdText(cents) + ' at NOWPayments (its minimum).') + ' Choose another cryptocurrency or a larger package. No payment was started.';

// ---------------- the notification (a verified hint; see the top of this file) ----------------
// NOWPayments signs JSON.stringify of the body with its keys sorted at every level (HMAC-SHA512,
// hex). Its Node example also turns arrays into objects while sorting, its PHP and Python examples
// keep arrays and escape non-ASCII characters: any of these spellings, signed with the IPN secret,
// is accepted (each still needs the secret).
function sortDeep(v, arraysAsObjects) {
  if (Array.isArray(v)) return arraysAsObjects ? Object.keys(v).sort().reduce((o, k) => { o[k] = sortDeep(v[k], true); return o; }, {}) : v.map((x) => sortDeep(x, false));
  if (v && typeof v === 'object') return Object.keys(v).sort().reduce((o, k) => { o[k] = sortDeep(v[k], arraysAsObjects); return o; }, {});
  return v;
}
const asciiJson = (s) => s.replace(/[\u007f-￿]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
function signatures(body, secret) {
  const texts = new Set([JSON.stringify(sortDeep(body, false)), JSON.stringify(sortDeep(body, true))]);
  for (const t of [...texts]) texts.add(asciiJson(t));
  return [...texts].map((t) => crypto.createHmac('sha512', secret).update(t).digest('hex'));
}
function sign(body, secret = config().ipnSecret) { return crypto.createHmac('sha512', secret).update(JSON.stringify(sortDeep(body, false))).digest('hex'); }
function verifySignature(body, header, secret = config().ipnSecret) {
  const got = String(header || '').trim().toLowerCase();
  if (!secret || !/^[a-f0-9]{128}$/.test(got) || !body || typeof body !== 'object' || Array.isArray(body)) return false;
  let ok = false;
  for (const want of signatures(body, secret)) ok = crypto.timingSafeEqual(Buffer.from(want), Buffer.from(got)) || ok;
  return ok;
}
function notices(db) {
  const f = require('./financeAdmin').ensure(db);
  if (!Array.isArray(f.providerNotices)) f.providerNotices = [];
  return f.providerNotices;
}
const short = (v, n = 80) => (v === undefined || v === null ? null : String(v).slice(0, n));
const PID = /^\d{1,20}$/;
const ORDER_ID = /^ord_[a-f0-9]{16}$/;
function paymentsOf(order) { return Array.isArray(order?.nowpayments?.payments) ? order.nowpayments.payments : []; }
function paymentRecord(order, pid) {
  const list = paymentsOf(order);
  let p = list.find((x) => x.id === pid);
  if (!p) { p = { id: pid, seenAt: new Date().toISOString() }; order.nowpayments.payments = [...list, p]; }
  return p;
}
// Checks and records one notification. Returns { status, message, save }.
function receiveIpn(db, raw, headers, ip) {
  const security = require('./security');
  if (!configured()) return { status: 404, message: 'Unknown provider.' };
  const c = config();
  const refuse = (detail, status = 401) => { security.logEvent(db, { type: 'payment_webhook_refused', severity: 'high', ip: ip || null, detail: 'NOWPayments notification refused: ' + detail }); return { status, message: 'Refused.', save: true }; };
  if (c.ipnIps.length && !c.ipnIps.includes(String(ip || ''))) return refuse('sent from ' + String(ip || 'unknown') + ', not an address in NOWPAYMENTS_IPN_IPS', 403);
  let body, exact;
  try { body = JSON.parse(String(raw || '')); exact = parseExact(String(raw || '')); } catch { return refuse('not JSON', 400); }
  if (!verifySignature(body, headers['x-nowpayments-sig'])) return refuse('x-nowpayments-sig does not match (not signed with this account\'s IPN secret)');
  // Withdrawal and custody notifications (not used by TokenBlox) are acknowledged and ignored.
  if (exact.payment_id === undefined || exact.payment_status === undefined) return { status: 200, message: 'Ignored.', save: false };
  const pid = String(exact.payment_id), orderId = String(exact.order_id || '');
  if (!PID.test(pid) || !ORDER_ID.test(orderId)) return { status: 200, message: 'Ignored.', save: false };
  const order = (db.finance?.orders || []).find((o) => o.id === orderId && o.provider === 'nowpayments');
  if (!order || !order.nowpayments?.invoiceId) return refuse('order ' + orderId + ' has no NOWPayments invoice', 200);
  const n = { provider: 'nowpayments', paymentId: pid, invoiceId: short(exact.invoice_id, 20), parentPaymentId: short(exact.parent_payment_id, 20), orderId, status: short(exact.payment_status, 30), payAmount: short(exact.pay_amount, 40), actuallyPaid: short(exact.actually_paid, 40), payCurrency: short(exact.pay_currency, 20), priceAmount: short(exact.price_amount, 20), priceCurrency: short(exact.price_currency, 10), outcomeAmount: short(exact.outcome_amount, 40), outcomeCurrency: short(exact.outcome_currency, 20), updatedAt: short(exact.updated_at, 40) };
  const list = notices(db);
  if (list.some((x) => x.provider === 'nowpayments' && x.paymentId === pid && x.status === n.status && x.actuallyPaid === n.actuallyPaid && x.updatedAt === n.updatedAt)) return { status: 200, message: 'Already recorded.', save: false };
  list.push({ id: require('./store').id('pnt'), ...n, receivedAt: new Date().toISOString(), state: 'pending' });
  // The payment is now known, so the payout job asks NOWPayments about it. What the order page
  // shows meanwhile is NOWPayments' own status (a newer notice never loses to an older one).
  const p = paymentRecord(order, pid);
  if (!p.checkedAt && STATUSES.includes(n.status) && String(n.updatedAt || '') >= String(p.notifiedAt || '')) { p.status = n.status; p.notifiedAt = n.updatedAt || null; }
  return { status: 200, message: 'Recorded.', save: true };
}

// ---------------- money owed back to payers ----------------
// Coin NOWPayments forwarded to TokenBlox's wallet for an order but that TokenBlox did not use for
// it: more than the price, a short payment, a repeated deposit, a second payment, a payment it
// could not confirm. It is never credited: it is kept on the order (order.nowpayments.owedBack)
// as owed back to the payer until the owner records that it was returned from the wallet.
const OWED_KINDS = { shortfall: 'the payment could not be accepted for the order', overpaid: 'paid more than the price', partial: 'only part of the price was paid', late: 'paid after the order had ended', extra: 'paid again after the order was paid', repeat: 'sent again to the same payment address', review: 'paid, but it could not be confirmed for the order' };
function owedOf(order) { return Array.isArray(order?.nowpayments?.owedBack) ? order.nowpayments.owedBack : []; }
// One open amount per payment and reason: a later answer about the same payment (more arrived, or
// its status changed) updates it or replaces it, so the same money is never owed back twice.
function recordOwed(db, order, { paymentId, coin: c, amount, kind, nowMs = Date.now() }) {
  const got = units(amount);
  if (got === null || got <= 0n || !order.nowpayments) return null;
  const at = new Date(nowMs).toISOString();
  const same = owedOf(order).find((x) => x.paymentId === paymentId && x.kind === kind && x.status !== 'replaced');
  if (same) {
    // A repeated check records nothing new; an open amount follows what really arrived.
    if (same.status === 'open' && units(same.amount) !== got) {
      const before = same.amount;
      same.amount = unitsText(got); same.updatedAt = at;
      require('./store').audit(db, { action: 'finance_nowpayments_owed_updated', targetType: 'order', targetId: order.id, before: { owedId: same.id, amount: before }, after: { owedId: same.id, amount: same.amount, kind } });
    }
    return null;
  }
  // The same payment's earlier open amount (another reason) is replaced by this one.
  for (const x of owedOf(order)) if (x.paymentId === String(paymentId) && x.status === 'open' && x.kind !== 'overpaid') settleOwed(db, order, x, 'replaced', 'Replaced by a later answer about the same payment (' + kind + ').', nowMs);
  const entry = { id: require('./store').id('owe'), paymentId: String(paymentId), coin: String(c || order.cryptoCoin || '').toUpperCase().slice(0, 20), amount: unitsText(got), kind, status: 'open', recordedAt: new Date(nowMs).toISOString() };
  order.nowpayments.owedBack = [...owedOf(order), entry];
  require('./store').audit(db, { action: 'finance_nowpayments_owed_recorded', targetType: 'order', targetId: order.id, after: { owedId: entry.id, paymentId: entry.paymentId, coin: entry.coin, amount: entry.amount, kind } });
  require('./store').notify(db, order.userId, 'wallet', 'Crypto payment not added', entry.amount + ' ' + entry.coin + ' received for order ' + order.id + ' was not added as Tokens. It is owed back to you and returned by hand: open the order to see how.', '/wallet/orders/' + order.id);
  return entry;
}
// Closes an open amount without a return: 'applied' (the payment completed and was credited to
// the order, so nothing is owed) or 'replaced' (a later answer about the same payment).
function settleOwed(db, order, x, status, reason, nowMs = Date.now()) {
  if (x.status !== 'open') return;
  x.status = status;
  x[status] = { at: new Date(nowMs).toISOString(), reason };
  require('./store').audit(db, { action: 'finance_nowpayments_owed_' + status, targetType: 'order', targetId: order.id, before: { owedId: x.id, status: 'open' }, after: { owedId: x.id, status, amount: x.amount, coin: x.coin, kind: x.kind } });
}

// ---------------- deciding what NOWPayments' answer means ----------------
// Returns { wait }, { credit, overpaid }, { fail }, { partial }, { refunded }, { review }, { extra }.
function decide(order, pid, api) {
  const n = order.nowpayments || {}, k = coin(order.cryptoCoin);
  if (!api || typeof api !== 'object') return { wait: 'NOWPayments did not answer.' };
  if (String(api.payment_id ?? '') !== pid) return { review: 'NOWPayments answered for another payment.' };
  if (String(api.order_id ?? '') !== order.id) return { review: 'NOWPayments lists this payment under another order.' };
  if (api.invoice_id !== null && api.invoice_id !== undefined && String(api.invoice_id) !== n.invoiceId) return { review: 'The payment belongs to another invoice.' };
  const status = String(api.payment_status || '');
  const paid = units(api.actually_paid) ?? 0n;
  if (String(api.pay_currency || '').toLowerCase() !== k.code) return { review: 'Paid in ' + String(api.pay_currency || 'an unknown coin') + ', not ' + k.code + '.', paid };
  if (String(api.price_currency || '').toLowerCase() !== 'usd') return { review: 'The payment is not priced in USD.', paid };
  if (toCents(api.price_amount) !== Number(order.totalCents || order.priceCents)) return { review: 'The payment\'s price (' + String(api.price_amount) + ' USD) is not the order total.', paid };
  if (WAITING.includes(status) || !status) return { wait: 'Payment ' + (status || 'unknown') + '.' };
  if (FAILED.includes(status)) return { fail: status, paid };
  if (status === 'refunded') return { refunded: true };
  if (status === 'partially_paid') return { partial: true, paid };
  if (status !== 'finished') return { wait: 'Unknown NOWPayments status ' + status + '.' };
  if (api.parent_payment_id !== null && api.parent_payment_id !== undefined && String(api.parent_payment_id) !== '') return { review: 'A repeated deposit to an earlier payment\'s address (parent payment ' + String(api.parent_payment_id).slice(0, 20) + ').', paid, kind: 'repeat' };
  const due = units(api.pay_amount);
  if (due === null || due <= 0n) return { review: 'NOWPayments did not report the amount asked.', paid };
  if (paid < due) return { review: 'Underpaid: received ' + String(api.actually_paid) + ' of ' + String(api.pay_amount) + ' ' + k.code + '.', paid, kind: 'partial' };
  if (n.creditedPaymentId && n.creditedPaymentId !== pid) return { extra: true, paid };
  return { credit: true, paid, due, overpaid: paid > due ? paid - due : 0n };
}
// What a payment cost TokenBlox. The buyer pays every fee (fee paid by user), so TokenBlox's cost
// should be nothing: NOWPayments forwards at least the price in the coin (NOWPayments' own estimate
// of the order total without fees, taken when the invoice was made). If it forwards less, the
// difference is TokenBlox's cost: it is never hidden. It is booked as a provider fee with the
// settlement, and the owner is told (feeOf returns shortfall). What the buyer paid in fees is shown
// too (buyerFee: amount asked less the price in the coin). Missing or inconsistent figures make it
// "unknown" (the owner enters the cost).
function feeOf(order, api) {
  const total = Number(order.totalCents || order.priceCents), k = coin(order.cryptoCoin);
  const paid = units(api.actually_paid), due = units(api.pay_amount), out = units(api.outcome_amount);
  const ref = priceReference(order, api), price = ref ? ref.amount : null;
  if (paid === null || due === null || out === null || due <= 0n || !(total > 0)) return { status: 'unknown', reason: 'NOWPayments did not report the amount paid, asked and forwarded.' };
  if (String(api.outcome_currency || '').toLowerCase() !== k.code) return { status: 'unknown', reason: 'The payment was forwarded in ' + String(api.outcome_currency || 'an unknown coin') + ', not ' + k.code + '.' };
  if (out > paid) return { status: 'unknown', reason: 'NOWPayments reports forwarding more than was paid.' };
  if (price === null || price <= 0n) return { status: 'unknown', reason: 'The price in ' + k.code + ' (NOWPayments\' estimate when the buyer went to pay) is not known, so whether the full price arrived cannot be checked.' };
  const base = { paid: unitsText(paid), asked: unitsText(due), forwarded: unitsText(out), price: unitsText(price), priceAt: ref.at, priceSource: ref.source, buyerFee: due > price ? unitsText(due - price) : '0', coin: k.id };
  if (out >= price) return { status: 'ok', feeCents: 0, shortfallCents: 0, ...base };
  // Less than the price arrived: valued at the price's own rate (order total / price in the coin),
  // rounded up so TokenBlox's books never show more than it has.
  const cents = Number((BigInt(total) * (price - out) + price - 1n) / price);
  if (cents >= total) return { status: 'unknown', reason: 'NOWPayments forwarded almost nothing of the price.' };
  return { status: 'ok', feeCents: cents, shortfallCents: cents, shortfall: unitsText(price - out), ...base };
}

// ---------------- settlement proof (the payout transaction on the blockchain) ----------------
const TOLERANCE_MS = 2 * 3600000;
function proofReady(id) {
  const k = coin(id);
  if (!k || !walletAddress(id)) return false;
  if (k.chain === 'eth') return require('./usdtCheck').configured();
  if (k.chain === 'btc') return require('./btcCheck').apisReady();
  if (k.chain === 'sol') return require('./solCheck').configured();
  return false;
}
// What the payout transaction pays TokenBlox's wallet, read from every configured source, which
// must agree. Returns { state: verified | pending | rejected | error, reason, units }.
async function proveUsdt(txHash, { address, notBeforeMs, fetchImpl }) {
  const usdtCheck = require('./usdtCheck');
  if (!/^0x[0-9a-f]{64}$/i.test(txHash)) return { state: 'rejected', reason: 'The payout transaction hash is not an Ethereum transaction hash.' };
  const seen = [];
  for (const url of usdtCheck.nodeUrls()) {
    const ev = await usdtCheck.fetchEvidence(txHash, url);
    if (String(ev.chainId).toLowerCase() !== '0x1') return { state: 'error', reason: 'An Ethereum node is not on mainnet.' };
    const r = ev.receipt;
    if (!r) return { state: 'pending', reason: 'The payout transaction is not on Ethereum yet.' };
    if (String(r.transactionHash || '').toLowerCase() !== txHash.toLowerCase()) return { state: 'error', reason: 'A node answered for another transaction.' };
    if (String(r.status).toLowerCase() !== '0x1') return { state: 'rejected', reason: 'The payout transaction failed on Ethereum.' };
    const to = usdtCheck.topicFor(address);
    let got = 0n;
    for (const l of r.logs || []) if (!l.removed && String(l.address || '').toLowerCase() === usdtCheck.USDT_CONTRACT && String(l.topics?.[0] || '').toLowerCase() === usdtCheck.TRANSFER_TOPIC && (l.topics || []).length === 3 && String(l.topics[2]).toLowerCase() === to) got += BigInt(l.data);
    const block = BigInt(r.blockNumber), latest = BigInt(ev.latest), time = Number(BigInt(ev.block.timestamp)) * 1000;
    seen.push({ got, block, conf: Number(latest - block + 1n), time });
  }
  if (!seen.length) return { state: 'error', reason: 'No Ethereum node is set up.' };
  if (seen.some((s) => s.got !== seen[0].got || s.block !== seen[0].block)) return { state: 'pending', reason: 'The Ethereum nodes do not agree yet.' };
  const s = seen[0];
  if (s.got === 0n) return { state: 'rejected', reason: 'The payout transaction sends no USDT to TokenBlox\'s wallet (NOWPAYMENTS_USDT_ADDRESS).' };
  if (s.time < notBeforeMs - TOLERANCE_MS) return { state: 'rejected', reason: 'The payout transaction is older than the order.' };
  const minConf = usdtCheck.minConfirmations();
  if (Math.min(...seen.map((x) => x.conf)) < minConf) return { state: 'pending', reason: 'Waiting for confirmations (' + Math.min(...seen.map((x) => x.conf)) + ' of ' + minConf + ').' };
  // USDT has 6 decimals: in the 18-decimal units used here.
  return { state: 'verified', units: s.got * 10n ** 12n, reason: 'On Ethereum: ' + unitsText(s.got * 10n ** 12n) + ' USDT to the payout wallet, ' + Math.min(...seen.map((x) => x.conf)) + ' confirmations.' };
}
async function proveBtc(txid, { address, notBeforeMs, fetchImpl }) {
  const btcCheck = require('./btcCheck'), btc = require('./btc');
  if (!/^[0-9a-f]{64}$/i.test(txid)) return { state: 'rejected', reason: 'The payout transaction id is not a Bitcoin transaction id.' };
  const urls = btcCheck.apiUrls();
  const txs = [], tips = [];
  for (const url of urls) { const a = btcCheck.api(url, { fetchImpl }); txs.push(await a.tx(txid.toLowerCase())); tips.push(await a.tip()); }
  if (txs.some((t) => !t)) return { state: 'pending', reason: 'The payout transaction is not on Bitcoin yet (by both APIs).' };
  if (!btcCheck.sameTx(txs[0], txs[1])) return { state: 'pending', reason: 'The two Bitcoin APIs do not agree on the transaction yet.' };
  const tx = txs[0], to = btc.normalize(address);
  const sats = tx.vout.filter((o) => btc.normalize(o.scriptpubkey_address || '') === to).reduce((s, o) => s + Number(o.value), 0);
  if (!sats) return { state: 'rejected', reason: 'The payout transaction pays nothing to TokenBlox\'s wallet (NOWPAYMENTS_BTC_ADDRESS).' };
  if (!tx.status?.confirmed || !txs[1].status?.confirmed || tx.status.block_hash !== txs[1].status.block_hash) return { state: 'pending', reason: 'Not mined yet (or the APIs see it in different blocks).' };
  if (tx.status.block_time * 1000 < notBeforeMs - TOLERANCE_MS) return { state: 'rejected', reason: 'The payout transaction is older than the order.' };
  const conf = Math.min(...tips.map((h) => h - tx.status.block_height + 1)), minConf = btcCheck.minConfirmations();
  if (conf < minConf) return { state: 'pending', reason: conf + ' of ' + minConf + ' confirmations.' };
  return { state: 'verified', units: BigInt(sats) * 10n ** 10n, reason: 'On Bitcoin: ' + btc.btcText(sats) + ' BTC to the payout wallet, ' + conf + ' confirmations.' };
}
// The proof for one credited order (network only; the caller compares it with the books).
async function prove(order, opts = {}) {
  const n = order.nowpayments, k = coin(order.cryptoCoin), hash = String(n.payoutHash || '');
  if (!hash) return { state: 'pending', reason: 'NOWPayments has not reported the payout transaction yet.' };
  const address = walletAddress(k.id);
  const notBeforeMs = Date.parse(order.createdAt);
  // Each chain has its own check: Ethereum (USDT ERC-20), Bitcoin, Solana (SOL and the two token mints).
  try { return k.chain === 'eth' ? await proveUsdt(hash, { address, notBeforeMs, fetchImpl: opts.fetchImpl }) : k.chain === 'btc' ? await proveBtc(hash, { address, notBeforeMs, fetchImpl: opts.fetchImpl }) : await require('./solCheck').prove(hash, { address, mint: k.mint, decimals: k.decimals, unit: k.unit, notBeforeMs, fetchImpl: opts.fetchImpl }); } catch (e) { return { state: 'error', reason: String(e?.message || e).replace(/https?:\/\/\S+/g, '[url]').slice(0, 160) }; }
}
// A payout transaction may carry several payments: it must pay the wallet at least what
// NOWPayments reported forwarding for every order that names it.
// Solana signatures are case-sensitive; hex hashes are compared without case.
function claimsOn(db, order) {
  const k = coin(order.cryptoCoin), hash = String(order.nowpayments.payoutHash || '');
  return pOrders(db).filter((o) => o.cryptoCoin === order.cryptoCoin && sameHash(k, o.nowpayments.payoutHash, hash) && o.nowpayments.forwarded && !['refunded', 'charged_back'].includes(o.status)).reduce((s, o) => s + (units(o.nowpayments.forwarded) ?? 0n), 0n);
}

// ---------------- the background job (payout tick) ----------------
function dropFailedStep() { try { require('./store').discardUncommitted(); } catch {} }
const atomic = (fn) => async () => { try { return await fn(); } catch (e) { dropFailedStep(); throw e; } };
let syncRunning = false;
async function sync(loadDb, saveDb, opts = {}) {
  if (syncRunning) return { checked: 0, applied: 0, settled: 0, busy: true };
  syncRunning = true;
  try { return await syncOnce(loadDb, saveDb, opts); } finally { syncRunning = false; }
}
const pOrders = (db) => (db.finance?.orders || []).filter((o) => o.provider === 'nowpayments' && o.nowpayments?.invoiceId);
// Payments to ask NOWPayments about: not finished with, with a new notice or not asked for two
// minutes, for up to seven days; and a credited payment until its payout transaction is known.
function dueChecks(db, nowMs) {
  const pending = new Set(notices(db).filter((x) => x.provider === 'nowpayments' && x.state === 'pending').map((x) => x.paymentId));
  const out = [];
  for (const o of pOrders(db)) for (const p of paymentsOf(o)) {
    if (p.done && !(p.id === o.nowpayments.creditedPaymentId && o.status === 'captured' && !o.nowpayments.payoutHash)) continue;
    if (p.stale) continue;
    if (pending.has(p.id) || nowMs - Date.parse(p.checkedAt || 0) >= POLL_MS) out.push([o.id, p.id]);
  }
  return out;
}
async function syncOnce(loadDb, saveDb, opts = {}) {
  // Switched off (keys removed): nothing is asked of NOWPayments, but payments already credited
  // still settle (blockchain proof or the owner's confirmation need no NOWPayments call).
  if (!configured()) return { checked: 0, applied: 0, settled: await settleWaiting(loadDb, saveDb, opts) };
  const security = require('./security'), payments = require('./payments');
  const nowMs = opts.nowMs || Date.now();
  // 1. What to ask; orders whose invoice ended unpaid fail; payments unfinished for 7 days go to the owner.
  const todo = await security.serialize(async () => {
    const db = loadDb();
    let changed = false;
    for (const o of pOrders(db)) {
      for (const p of paymentsOf(o)) if (!p.done && !p.stale && nowMs - Date.parse(p.seenAt || o.nowpayments.createdAt) >= STALE_MS) { p.stale = new Date(nowMs).toISOString(); changed = true; flagOwner(db, o, 'nowpayments_review', 'Order ' + o.id + ': payment ' + p.id + ' was not finished by NOWPayments within 7 days (last status: ' + (p.status || 'unknown') + '). No Tokens were added; check it in NOWPayments.'); }
      if (o.status === 'created' && !openHolds(o).length && nowMs - Date.parse(o.nowpayments.createdAt) >= FAIL_AFTER_MS && !paymentsOf(o).some((p) => !p.done && !p.stale)) {
        const r = payments.applyVerified(db, 'nowpayments', { provider: 'nowpayments', eventId: 'nowpayments:invoice:' + o.nowpayments.invoiceId + ':ended', type: 'failed', orderId: o.id, amountCents: Number(o.totalCents || o.priceCents), currency: 'USD', feeCents: 0 }, nowMs);
        if (r.applied || r.duplicate) { o.nowpayments.endedAt = o.nowpayments.endedAt || new Date(nowMs).toISOString(); changed = true; }
      }
    }
    if (changed) saveDb(db);
    return dueChecks(db, nowMs);
  });
  // 2. Ask NOWPayments.
  const answers = [];
  for (const [oid, pid] of todo) { try { answers.push({ oid, pid, api: await getPayment(pid, opts) }); } catch (e) { answers.push({ oid, pid, api: null, err: String(e.message || e).slice(0, 80) }); } }
  // 3. Apply each answer in its own queued step: a failure drops only that step's changes.
  let applied = 0;
  for (const a of answers) {
    try {
      applied += await security.serialize(atomic(async () => { const db = loadDb(); const r = applyAnswer(db, payments, a, nowMs); saveDb(db); return r; }));
    } catch (e) {
      const why = String(e?.message || e).slice(0, 120);
      await security.serialize(async () => {
        dropFailedStep();
        const db = loadDb(), order = pOrders(db).find((o) => o.id === a.oid);
        if (!order) return;
        const p = paymentsOf(order).find((x) => x.id === a.pid); if (p) p.checkedAt = new Date(nowMs).toISOString();
        flagOwner(db, order, 'nowpayments_review', 'Order ' + order.id + ': checking NOWPayments\' answer for payment ' + a.pid + ' failed (' + why + '). No Tokens were added; check it in NOWPayments.');
        saveDb(db);
      }).catch(() => {});
    }
  }
  // 4. Credits the owner requested for held payments: asked again from NOWPayments first. A
  // network failure leaves the request waiting for the next run; nothing is credited from it.
  const rechecks = await security.serialize(async () => pOrders(loadDb()).flatMap((o) => openHolds(o).filter((h) => h.approval?.status === 'requested').map((h) => [o.id, h.paymentId])));
  for (const [oid, pid] of rechecks) {
    let api;
    try { api = await getPayment(pid, opts); } catch { continue; }
    try {
      applied += await security.serialize(atomic(async () => { const db = loadDb(), o = pOrders(db).find((x) => x.id === oid); const r = o ? recheckHeld(db, payments, o, api, nowMs, pid) : 0; saveDb(db); return r; }));
    } catch (e) { dropFailedStep(); console.error('[nowpayments] recheck ' + oid, String(e?.message || e).slice(0, 120)); }
  }
  const settled = await settleWaiting(loadDb, saveDb, opts);
  // Keep NOWPayments' minimums fresh for the checkout (a failure only leaves them unknown).
  for (const k of availableCoins()) if (knownMinimum(k.id, nowMs) === null) { try { await refreshMinimum(k.id, opts); } catch {} }
  return { checked: answers.length, applied, settled };
}
function applyAnswer(db, payments, a, nowMs) {
  const order = pOrders(db).find((o) => o.id === a.oid);
  const p = order && paymentsOf(order).find((x) => x.id === a.pid);
  if (!p) return 0;
  const n = order.nowpayments, k = coin(order.cryptoCoin), at = new Date(nowMs).toISOString();
  p.checkedAt = at;
  for (const x of notices(db)) if (x.provider === 'nowpayments' && x.paymentId === a.pid && x.state === 'pending') { x.state = 'checked'; x.checkedAt = at; }
  if (!a.api) return 0;
  const api = a.api;
  // NOWPayments' figures for this payment, as shown on the order page and in Admin → Finance.
  Object.assign(p, { status: short(api.payment_status, 30), payAmount: short(api.pay_amount, 40), actuallyPaid: short(api.actually_paid, 40), outcomeAmount: short(api.outcome_amount, 40), outcomeCurrency: short(api.outcome_currency, 20), payinHash: short(api.payin_hash, 100), payoutHash: short(api.payout_hash, 100), parentPaymentId: short(api.parent_payment_id, 20), updatedAt: short(api.updated_at, 40) });
  // A credited payment: only its payout transaction is still awaited.
  if (n.creditedPaymentId === a.pid && order.status !== 'created') {
    if (String(api.payment_status) === 'refunded' && !p.refundSeen) { p.refundSeen = at; flagOwner(db, order, 'nowpayments_review', 'Order ' + order.id + ': NOWPayments now reports the credited payment ' + a.pid + ' as refunded. Check it; if the money went back to the payer, record the refund in Admin → Finance → NOWPayments.'); }
    if (api.payout_hash && !n.payoutHash) n.payoutHash = String(api.payout_hash).slice(0, 100);
    if (n.payoutHash) p.done = at;
    return 0;
  }
  const d = decide(order, a.pid, api);
  if (d.wait) return 0;
  // Partly paid is not final: NOWPayments can still move the payment to finished (the rest
  // arrived), so it stays watched (until it is 7 days old) and its owed-back amount follows it.
  if (d.partial) delete p.done; else p.done = at;
  const flagOnce = (type, text) => { if (p.flagged !== text) { p.flagged = text; flagOwner(db, order, type, 'Order ' + order.id + ' (payment ' + a.pid + '): ' + text); } };
  if (d.review) {
    p.review = d.review;
    flagOnce('nowpayments_review', d.review + ' No Tokens were added.');
    // Owed back in the coin that was really paid (a wrong-asset deposit is in another coin).
    const paidCoin = coinByCode(api.pay_currency)?.id || String(api.pay_currency || k.id).toUpperCase().slice(0, 20);
    if (d.paid > 0n) recordOwed(db, order, { paymentId: a.pid, coin: paidCoin, amount: unitsText(d.paid), kind: d.kind || 'review', nowMs });
    return 0;
  }
  if (d.fail) {
    if (d.paid > 0n) { recordOwed(db, order, { paymentId: a.pid, coin: k.id, amount: unitsText(d.paid), kind: 'partial', nowMs }); flagOnce('nowpayments_partial_payment', 'ended ' + d.fail + ' after ' + unitsText(d.paid) + ' ' + k.code + ' arrived. No Tokens were added; it is recorded as owed back.'); }
    return 0;
  }
  if (d.partial) {
    recordOwed(db, order, { paymentId: a.pid, coin: k.id, amount: unitsText(d.paid), kind: 'partial', nowMs });
    flagOnce('nowpayments_partial_payment', 'partially paid (' + unitsText(d.paid) + ' of ' + String(api.pay_amount) + ' ' + k.code + '). No Tokens were added; it is recorded as owed back: return it from the wallet by hand, then record it in Admin → Finance → NOWPayments.');
    return 0;
  }
  if (d.refunded) return 0;
  if (d.extra) {
    recordOwed(db, order, { paymentId: a.pid, coin: k.id, amount: unitsText(d.paid), kind: 'extra', nowMs });
    flagOnce('nowpayments_late_payment', 'a second payment of ' + unitsText(d.paid) + ' ' + k.code + ' arrived after the order was paid. It is recorded as owed back.');
    return 0;
  }
  // d.credit: every check passed (the strict shortfall hold may still stop it).
  return creditPayment(db, payments, order, p, a.pid, api, d, nowMs, { hold: true });
}
// Strict hold (owner decision, October 2026: customers pay every fee, no tolerance). Nothing is
// credited automatically when TokenBlox cannot verify that the price reached it and that the buyer
// paid the fees on top:
//   'shortfall'   NOWPayments forwarded less than the price in the coin;
//   'unverified'  the amounts paid, asked or forwarded are missing or do not add up (feeOf unknown);
//   'fees'        NOWPayments says the buyer did not pay the fees, or the amount asked is not above
//                 the price in the coin.
// The payment is held for the owner (decideHeld): a credit is checked again with NOWPayments first
// (recheckHeld, by the payout job) and only then added; a refusal records what arrived as owed back.
// The saved answer and figures stay with the hold for the refund and reconciliation records. The
// buyer only sees that the payment is being reviewed.
const HOLD_FIELDS = ['payment_id', 'invoice_id', 'order_id', 'payment_status', 'pay_currency', 'price_currency', 'price_amount', 'pay_amount', 'actually_paid', 'outcome_amount', 'outcome_currency', 'payout_hash', 'parent_payment_id', 'is_fee_paid_by_user'];
// One hold per payment, kept in order.nowpayments.holds: an order with several held payments
// keeps each one traceable and decided on its own, and a hold is never overwritten.
function holdsOf(order) {
  const n = order?.nowpayments;
  if (Array.isArray(n?.holds)) return n.holds;
  return n?.shortfallHold ? [n.shortfallHold] : []; // a single hold saved before the list existed
}
function openHolds(order) { return holdsOf(order).filter((h) => h.status === 'open'); }
// The hold of one payment, or (without a payment id) the newest hold of the order.
function holdFor(order, pid = null) { const list = holdsOf(order); return pid ? list.find((h) => h.paymentId === String(pid)) || null : list[list.length - 1] || null; }
// Why fees may not have been paid on top, or ''.
function feesNotOnTop(api, fee, k) {
  if (api.is_fee_paid_by_user !== undefined && api.is_fee_paid_by_user !== null && !isTrue(api.is_fee_paid_by_user)) return 'NOWPayments reports this payment without fees paid by the buyer (is_fee_paid_by_user ' + String(api.is_fee_paid_by_user).slice(0, 10) + ').';
  if (fee.status === 'ok' && fee.buyerFee === '0') return 'the amount asked (' + fee.asked + ' ' + k.code + ') is not more than the price in the coin (' + fee.price + '): the fees were not added on top.';
  return '';
}
function holdWhy(order, api) {
  const fee = feeOf(order, api), k = coin(order.cryptoCoin), fees = feesNotOnTop(api, fee, k);
  const why = fee.status !== 'ok' ? 'unverified' : fee.shortfallCents > 0 ? 'shortfall' : fees ? 'fees' : '';
  return { why, fee, fees };
}
const HOLD_LABEL = { shortfall: 'less than the price arrived', unverified: 'the figures could not be verified', fees: 'the fees were not paid on top' };
function holdPayment(db, order, p, pid, api, { why, fee, fees }, nowMs) {
  const n = order.nowpayments, at = new Date(nowMs).toISOString(), k = coin(order.cryptoCoin);
  p.review = 'Held: ' + HOLD_LABEL[why] + '.';
  // A payment is held once; another payment of the same order gets its own hold.
  if (holdFor(order, pid)) return 0;
  const earlier = holdsOf(order);
  delete n.shortfallHold;
  n.holds = [...earlier, { paymentId: pid, status: 'open', why, at, fee: { ...fee, at }, api: Object.fromEntries(HOLD_FIELDS.filter((f) => api[f] !== undefined).map((f) => [f, api[f] === null ? null : String(api[f]).slice(0, 100)])) }];
  const detail = why === 'shortfall' ? 'the buyer paid ' + fee.asked + ' ' + k.code + ' (price plus fees), but NOWPayments forwarded ' + fee.forwarded + ' ' + k.code + ', ' + fee.shortfall + ' ' + k.code + ' (about $' + usdText(fee.shortfallCents) + ') less than the price (' + fee.price + ').'
    : why === 'unverified' ? 'TokenBlox cannot verify this payment: ' + fee.reason : fees;
  flagOwner(db, order, why === 'shortfall' ? 'nowpayments_shortfall_hold' : 'nowpayments_payment_held', 'Order ' + order.id + ' (payment ' + pid + '): ' + detail + ' No Tokens were added: credit it (checked again with NOWPayments first) or refuse it in Admin → Finance → NOWPayments.');
  require('./store').notify(db, order.userId, 'wallet', 'Payment being reviewed', 'Your payment for order ' + order.id + ' is being reviewed. Contact Support if you need assistance.', '/wallet/orders/' + order.id);
  return 0;
}
// Credits one confirmed payment to its order. With `hold`, a payment TokenBlox cannot fully verify
// is held instead (holdPayment). Returns 1 when credited.
function creditPayment(db, payments, order, p, pid, api, d, nowMs, { hold = false } = {}) {
  const n = order.nowpayments, k = coin(order.cryptoCoin);
  const flagOnce = (type, text) => { if (p.flagged !== text) { p.flagged = text; flagOwner(db, order, type, 'Order ' + order.id + ' (payment ' + pid + '): ' + text); } };
  if (owedOf(order).some((x) => x.paymentId === pid && x.status === 'returned')) { p.review = 'Money from this payment was already returned to the payer.'; flagOnce('nowpayments_review', p.review + ' Not credited; check it in NOWPayments.'); return 0; }
  if (hold) { const h = holdWhy(order, api); if (h.why) return holdPayment(db, order, p, pid, api, h, nowMs); }
  const r = payments.applyVerified(db, 'nowpayments', { provider: 'nowpayments', eventId: 'nowpayments:' + pid + ':paid', type: 'captured', orderId: order.id, txnId: pid, amountCents: Number(order.totalCents || order.priceCents), currency: 'USD', feeCents: 0 }, nowMs);
  if (!r.applied) {
    // The order could not take this payment (cancelled, or ended and paid another way): the money is owed back.
    p.review = 'NOWPayments confirmed the payment, but the order could not take it (' + String(r.error || 'duplicate') + ').';
    if (!r.duplicate) { recordOwed(db, order, { paymentId: pid, coin: k.id, amount: unitsText(d.paid), kind: 'late', nowMs }); flagOnce('nowpayments_late_payment', p.review + ' It is recorded as owed back.'); }
    return 0;
  }
  n.creditedPaymentId = pid;
  // The money owed back while this payment was only partly paid is now used for the order.
  for (const x of owedOf(order)) if (x.paymentId === pid && x.kind === 'partial') settleOwed(db, order, x, 'applied', 'The payment was completed and credited to the order.', nowMs);
  n.forwarded = decimalText(api.outcome_amount);
  if (api.payout_hash) n.payoutHash = String(api.payout_hash).slice(0, 100);
  else delete p.done;
  delete n.review;
  // TokenBlox's cost (nothing when NOWPayments forwarded the full price): a problem with it never
  // undoes the credit; the owner is told, and a shortfall is booked openly with the settlement.
  n.fee = { ...feeOf(order, api), at: new Date(nowMs).toISOString() };
  // Fee paid by the buyer, checked again on the payment itself: NOWPayments' answer (when it names
  // the setting) and the amount asked, which must be more than the price in the coin.
  const feeFlag = feesNotOnTop(api, n.fee, k);
  n.feeOnTop = !feeFlag;
  if (feeFlag) flagOwner(db, order, 'nowpayments_fee_not_on_top', 'Order ' + order.id + ': ' + feeFlag + ' Check the invoice settings in NOWPayments.');
  if (n.fee.status !== 'ok') flagOwner(db, order, 'nowpayments_fee_unknown', 'Order ' + order.id + ': ' + n.fee.reason + ' The payment settles once you record TokenBlox\'s cost for it in Admin → Finance → NOWPayments.');
  else if (n.fee.shortfallCents > 0) flagOwner(db, order, 'nowpayments_fee_shortfall', 'Order ' + order.id + ': the buyer paid ' + n.fee.asked + ' ' + k.code + ' (price plus fees), but NOWPayments forwarded ' + n.fee.forwarded + ' ' + k.code + ', ' + n.fee.shortfall + ' ' + k.code + ' less than the price (' + n.fee.price + '). The difference, about $' + usdText(n.fee.shortfallCents) + ', is booked as a provider fee when the payment settles. Ask NOWPayments about it.');
  if (d.overpaid > 0n) {
    recordOwed(db, order, { paymentId: pid, coin: k.id, amount: unitsText(d.overpaid), kind: 'overpaid', nowMs });
    flagOwner(db, order, 'nowpayments_overpaid', 'Order ' + order.id + ' was overpaid by ' + unitsText(d.overpaid) + ' ' + k.code + '. The Tokens for the order were added; the difference is recorded as owed back: return it from the wallet by hand, then record it in Admin → Finance → NOWPayments.');
  }
  return 1;
}
// Why a credited payment may not settle yet, or null.
function settleStop(o) {
  const n = o.nowpayments;
  if (n.settleBlocked) return 'blocked';
  if (n.fee?.status !== 'ok') return 'fee';
  if (!n.payoutHash && !n.receivedConfirmed) return 'payout';
  if (!n.receivedConfirmed && !proofReady(o.cryptoCoin)) return 'manual';
  return null;
}
function unsettled(db) { return pOrders(db).filter((o) => o.status === 'captured' && !o.settledAt && o.nowpayments.creditedPaymentId).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt))); }
function settleEvent(db, o, nowMs) {
  const n = o.nowpayments, tries = Number(n.settleAttempt || 0);
  return require('./payments').applyVerified(db, 'nowpayments', { provider: 'nowpayments', eventId: 'nowpayments:' + n.creditedPaymentId + ':settled' + (tries ? ':' + tries : ''), type: 'settled', orderId: o.id, txnId: n.creditedPaymentId, amountCents: Number(o.totalCents || o.priceCents), currency: 'USD', feeCents: Number(n.fee?.feeCents || 0) }, nowMs);
}
async function settleWaiting(loadDb, saveDb, opts = {}) {
  const security = require('./security'), payments = require('./payments');
  const nowMs = opts.nowMs || Date.now();
  const todo = await security.serialize(async () => unsettled(loadDb()).filter((o) => !settleStop(o) && nowMs - Date.parse(o.nowpayments.proof?.at || 0) >= POLL_MS).map((o) => o.id));
  let settled = 0;
  for (const oid of todo) {
    const snap = await security.serialize(async () => { const o = unsettled(loadDb()).find((x) => x.id === oid); return o ? JSON.parse(JSON.stringify(o)) : null; });
    if (!snap) continue;
    let proof = snap.nowpayments.receivedConfirmed ? { state: 'verified', reason: 'Confirmed by the owner.' } : await prove(snap, opts);
    try {
      const ok = await security.serialize(atomic(async () => {
        const db = loadDb(), o = unsettled(db).find((x) => x.id === oid);
        if (!o || settleStop(o)) return false;
        if (proof.state === 'verified' && !o.nowpayments.receivedConfirmed && proof.units < claimsOn(db, o)) proof = { state: 'rejected', reason: 'The payout transaction pays the wallet less than NOWPayments reported forwarding for the payments that name it.' };
        o.nowpayments.proof = { at: new Date(nowMs).toISOString(), state: proof.state, reason: String(proof.reason || '').slice(0, 200) };
        if (proof.state === 'rejected') {
          o.nowpayments.settleBlocked = { at: o.nowpayments.proof.at, reason: o.nowpayments.proof.reason };
          flagOwner(db, o, 'nowpayments_review', 'Order ' + o.id + ' did not settle: ' + o.nowpayments.proof.reason + ' Check the payout in NOWPayments and in the wallet; then confirm it arrived, or record a refund, in Admin → Finance → NOWPayments.');
          saveDb(db); return false;
        }
        if (proof.state !== 'verified') { saveDb(db); return false; }
        const r = settleEvent(db, o, nowMs);
        if (!r.applied) { o.nowpayments.settleBlocked = { at: o.nowpayments.proof.at, reason: String(r.error || 'refused').slice(0, 160) }; flagOwner(db, o, 'nowpayments_review', 'Order ' + o.id + ' could not be settled (' + o.nowpayments.settleBlocked.reason + ').'); }
        saveDb(db);
        return Boolean(r.applied);
      }));
      if (ok) settled++;
    } catch (e) { dropFailedStep(); console.error('[nowpayments] settling ' + oid, String(e?.message || e).slice(0, 120)); }
  }
  if (settled) {
    await security.serialize(atomic(async () => { const db = loadDb(); payments.clearDue(db, nowMs); saveDb(db); }))
      .catch((e) => { dropFailedStep(); console.error('[nowpayments] clearing after settlement', String(e?.message || e).slice(0, 120)); });
  }
  return settled;
}

// ---------------- owner actions (Admin → Finance → NOWPayments; owner + two-step code) ----------------
// Each is audited and raises a security event. NOWPayments is never asked to move money: refunds
// and returns are made by hand from TokenBlox's own wallet and only recorded here.
const REFUNDABLE = ['captured', 'settled', 'cleared', 'dispute_won'];
const isOwner = (u) => Boolean(u) && require('./roles').isOwner(u);
const cleanReason = (r) => String(r || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
function npOrder(db, orderId) { return pOrders(db).find((x) => x.id === orderId) || null; }
function ownerAudit(db, actor, action, o, why, before, after) {
  require('./store').audit(db, { actorUserId: actor.id, action: 'finance_nowpayments_' + action, targetType: 'order', targetId: o.id, reason: why, before, after });
  require('./security').logEvent(db, { type: 'finance_nowpayments_' + action, severity: 'high', userId: o.userId, detail: '@' + actor.username + ' ' + action.replace(/_/g, ' ') + ' for order ' + o.id + ': ' + why });
}
// A refund the owner made by hand from the payout wallet, for the order's full total: the normal
// refund rules (payments.reverseOrder) take the Tokens back. Once per order.
function recordManualRefund(db, actor, orderId, reason, nowMs = Date.now()) {
  if (!isOwner(actor)) return { error: 'Only the owner can record a refund.' };
  const o = npOrder(db, orderId);
  if (!o || !o.nowpayments.creditedPaymentId) return { error: 'NOWPayments order not found.' };
  if (o.status === 'refunded') return { error: 'This refund is already recorded.' };
  if (!REFUNDABLE.includes(o.status)) return { error: 'Only a paid order can be refunded (this one is ' + o.status + ').' };
  const why = cleanReason(reason);
  if (why.length < 10) return { error: 'Write what you refunded and how (at least 10 characters).' };
  const before = { status: o.status, settledAt: o.settledAt || null };
  const r = require('./payments').applyVerified(db, 'nowpayments', { provider: 'nowpayments', eventId: 'nowpayments:' + o.nowpayments.creditedPaymentId + ':refunded', type: 'refunded', orderId: o.id, txnId: o.nowpayments.creditedPaymentId, amountCents: Number(o.totalCents || o.priceCents), currency: 'USD', feeCents: 0 }, nowMs);
  if (!r.applied) return { error: r.duplicate ? 'This refund is already recorded.' : 'The refund could not be recorded: ' + String(r.error || 'refused') };
  o.nowpayments.manualRefund = { at: new Date(nowMs).toISOString(), byUserId: actor.id, reason: why.slice(0, 300) };
  const x = (db.finance.exposures || []).find((e) => e.orderId === o.id);
  ownerAudit(db, actor, 'manual_refund', o, why, before, { status: o.status, owedTokens: x ? x.tokens : 0 });
  return { ok: true, order: o, exposure: x || null };
}
// TokenBlox's cost for a payment whose figures were unclear: what NOWPayments forwarded short of
// the price, in dollars, as the owner reads it in NOWPayments (0 when the full price arrived; the
// buyer's own fees are never TokenBlox's). The payment may then settle; it is booked with the
// settlement.
function resolveFee(db, actor, orderId, feeDollars, reason, nowMs = Date.now()) {
  if (!isOwner(actor)) return { error: 'Only the owner can record a fee.' };
  const o = npOrder(db, orderId);
  if (!o || o.status !== 'captured' || !o.nowpayments.creditedPaymentId) return { error: 'That payment is not waiting to settle.' };
  if (o.nowpayments.fee?.status === 'ok') return { error: 'This payment\'s fee is already recorded.' };
  const total = Number(o.totalCents || o.priceCents), raw = String(feeDollars ?? '').trim();
  const cents = /^\d+(\.\d{1,2})?$/.test(raw) ? Math.round(Number(raw) * 100) : NaN;
  if (!Number.isSafeInteger(cents) || cents < 0 || cents >= total) return { error: 'Enter how much of the price did not arrive, in dollars (0 when the full price arrived), less than the order total.' };
  const why = cleanReason(reason);
  if (why.length < 10) return { error: 'Write where the figure comes from (at least 10 characters).' };
  const before = { fee: o.nowpayments.fee || null };
  o.nowpayments.fee = { status: 'ok', feeCents: cents, source: 'owner', at: new Date(nowMs).toISOString(), byUserId: actor.id };
  ownerAudit(db, actor, 'fee_recorded', o, why, before, { feeCents: cents });
  return { ok: true, order: o };
}
// The owner confirms the payment arrived in the payout wallet (when the blockchain check is not set
// up, or it was set aside): with the transaction, it settles on the next run. Or allows a payment
// set aside to be checked again.
function confirmReceived(db, actor, orderId, txid, reason, nowMs = Date.now()) {
  if (!isOwner(actor)) return { error: 'Only the owner can confirm a payment arrived.' };
  const o = npOrder(db, orderId);
  if (!o || o.status !== 'captured' || o.settledAt || !o.nowpayments.creditedPaymentId) return { error: 'That payment is not waiting to settle.' };
  if (o.nowpayments.receivedConfirmed) return { error: 'Already confirmed.' };
  const tx = String(txid || '').trim(), k = coin(o.cryptoCoin);
  if (!txidOk(k, tx)) return { error: 'Enter ' + txidHelp(k) + ' that paid the wallet.' };
  const why = cleanReason(reason);
  if (why.length < 10) return { error: 'Write what you checked in the wallet (at least 10 characters).' };
  const before = { settleBlocked: o.nowpayments.settleBlocked || null, payoutHash: o.nowpayments.payoutHash || null };
  o.nowpayments.receivedConfirmed = { at: new Date(nowMs).toISOString(), byUserId: actor.id, txid: txidKeep(k, tx), reason: why.slice(0, 300) };
  if (o.nowpayments.settleBlocked) { delete o.nowpayments.settleBlocked; o.nowpayments.settleAttempt = Number(o.nowpayments.settleAttempt || 0) + 1; }
  ownerAudit(db, actor, 'received_confirmed', o, why, before, { txid: txidKeep(k, tx) });
  return { ok: true, order: o };
}
function allowAgain(db, actor, orderId, reason) {
  if (!isOwner(actor)) return { error: 'Only the owner can change settlement.' };
  const o = npOrder(db, orderId);
  if (!o || o.status !== 'captured' || o.settledAt) return { error: 'That payment is not waiting to settle.' };
  if (!o.nowpayments.settleBlocked) return { error: 'This payment is not set aside.' };
  const why = cleanReason(reason);
  if (why.length < 10) return { error: 'Write why (at least 10 characters).' };
  const before = { settleBlocked: o.nowpayments.settleBlocked };
  delete o.nowpayments.settleBlocked; delete o.nowpayments.proof;
  o.nowpayments.settleAttempt = Number(o.nowpayments.settleAttempt || 0) + 1;
  ownerAudit(db, actor, 'settlement_allowed', o, why, before, {});
  return { ok: true, order: o };
}
// The owner returned money owed back to a payer by hand from the payout wallet. Nothing in the books
// changes: that money was never TokenBlox's. Once only; never blocked by the emergency pause.
function recordOwedReturned(db, actor, orderId, owedId, txid, reason, nowMs = Date.now()) {
  if (!isOwner(actor)) return { error: 'Only the owner can record a returned payment.' };
  const o = npOrder(db, orderId), x = o ? owedOf(o).find((y) => y.id === owedId) : null;
  if (!x) return { error: 'That amount owed back was not found.' };
  if (x.status !== 'open') return { error: 'This amount is already ' + x.status + '.' };
  const tx = String(txid || '').trim(), k = coin(x.coin);
  // A coin TokenBlox does not offer (a wrong-asset deposit): any plausible transaction id.
  if (k ? !txidOk(k, tx) : !/^[0-9A-Za-z]{32,128}$/.test(tx)) return { error: 'Enter ' + (k ? txidHelp(k) : 'the transaction id') + ' of the return.' };
  const why = cleanReason(reason);
  if (why.length < 10) return { error: 'Write what you returned and to which address (at least 10 characters).' };
  const before = { owedId: x.id, status: x.status };
  x.status = 'returned';
  x.returned = { at: new Date(nowMs).toISOString(), byUserId: actor.id, txid: k ? txidKeep(k, tx) : tx, reason: why.slice(0, 300) };
  ownerAudit(db, actor, 'owed_returned', o, why, before, { owedId: x.id, status: x.status, coin: x.coin, amount: x.amount, txid: x.returned.txid });
  return { ok: true, order: o, owed: x };
}
// The owner decides one held payment (opts.paymentId; may be left out when the order has only one
// open hold). 'credit' never credits from the saved answer: it asks for a fresh check, and the
// payout job (recheckHeld) asks NOWPayments again and credits only when the payment is still
// finished with the same figures. 'refuse' adds nothing and records what arrived as owed back to
// the payer, but only a known amount: NOWPayments' reported amount when it is a valid positive
// number, else the amount the owner found (opts.amount, in the coin). Without one the refusal is
// not recorded and the payment stays held with all its evidence. The order ends as failed only
// when nothing else of it is still held or under way. Once per hold.
function decideHeld(db, actor, orderId, decision, reason, nowMs = Date.now(), opts = {}) {
  if (!isOwner(actor)) return { error: 'Only the owner can decide a held payment.' };
  const o = npOrder(db, orderId);
  const open = o ? openHolds(o) : [];
  const h = opts.paymentId ? open.find((x) => x.paymentId === String(opts.paymentId)) : open.length === 1 ? open[0] : null;
  if (!h) return { error: open.length > 1 && !opts.paymentId ? 'Several payments of this order are held: choose which one.' : 'No payment of this order is waiting for your decision.' };
  if (!['credit', 'refuse'].includes(decision)) return { error: 'Choose credit or refuse.' };
  const why = cleanReason(reason);
  if (why.length < 10) return { error: 'Write why (at least 10 characters).' };
  const p = paymentsOf(o).find((x) => x.id === h.paymentId);
  if (!p) return { error: 'The held payment is missing from the order.' };
  const at = new Date(nowMs).toISOString();
  if (decision === 'credit') {
    if (o.status !== 'created') return { error: 'The order is no longer waiting for payment (' + o.status + '). Refuse the held payment instead.' };
    if (h.approval?.status === 'requested') return { error: 'A credit is already requested: NOWPayments is being asked again.' };
    const before = { approval: h.approval || null };
    h.approval = { status: 'requested', at, byUserId: actor.id, reason: why.slice(0, 300) };
    ownerAudit(db, actor, 'held_credit_requested', o, why, before, { paymentId: h.paymentId, why: h.why || 'shortfall' });
    return { ok: true, order: o, requested: true };
  }
  // The amount owed back: never a guess.
  const reported = units(h.api?.actually_paid);
  const typedText = String(opts.amount ?? '').trim();
  let owed = reported !== null && reported > 0n ? reported : null, source = 'nowpayments';
  if (typedText) {
    const typed = units(typedText);
    if (typed === null || typed <= 0n || !/^\d+(\.\d{1,18})?$/.test(typedText)) return { error: 'Enter the amount that arrived as a positive number in the coin (for example 0.00016).' };
    if (owed !== null && typed !== owed) return { error: 'NOWPayments reported ' + unitsText(owed) + ' for this payment. Refuse it with that amount, or check the payment in NOWPayments first.' };
    owed = typed; source = owed === reported ? 'nowpayments' : 'owner';
  }
  if (owed === null) return { error: 'The amount that arrived for payment ' + h.paymentId + ' is not known (NOWPayments did not report a valid amount). Find it in NOWPayments or the wallet and enter it; until then the payment stays held.', needsAmount: true };
  if (owed > 0n) recordOwed(db, o, { paymentId: h.paymentId, coin: o.cryptoCoin, amount: unitsText(owed), kind: 'shortfall', nowMs });
  if (h.approval?.status === 'requested') h.approval.status = 'withdrawn';
  h.status = 'refused';
  h.decision = { at, byUserId: actor.id, reason: why.slice(0, 300), owedAmount: unitsText(owed), amountSource: source };
  // The order ends only when nothing else of it is held or still under way.
  const busy = openHolds(o).length || paymentsOf(o).some((x) => x.id !== h.paymentId && !x.done && !x.stale);
  if (o.status === 'created' && !busy) require('./payments').applyVerified(db, 'nowpayments', { provider: 'nowpayments', eventId: 'nowpayments:' + h.paymentId + ':held-refused', type: 'failed', orderId: o.id, amountCents: Number(o.totalCents || o.priceCents), currency: 'USD', feeCents: 0 }, nowMs);
  ownerAudit(db, actor, 'held_refused', o, why, { status: 'open' }, { status: h.status, paymentId: h.paymentId, why: h.why || 'shortfall', shortfallCents: h.fee?.shortfallCents ?? null, owedAmount: unitsText(owed), amountSource: source });
  return { ok: true, order: o };
}
// The fields that must not have changed since a payment was held (identity and amounts).
const RECHECK_FIELDS = ['payment_id', 'invoice_id', 'order_id', 'pay_currency', 'price_currency', 'price_amount', 'pay_amount', 'actually_paid', 'outcome_amount', 'outcome_currency', 'parent_payment_id'];
const sameField = (a, b) => { const x = units(a), y = units(b); return x !== null && y !== null ? x === y : String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase(); };
// The payout job's step for a credit the owner requested: `api` is NOWPayments' answer now (null
// when it does not know the payment). Credits only a payment that is still finished, unchanged,
// and passes every check again; anything else refuses the automatic credit (the hold stays open
// for the owner). Returns 1 when credited.
function recheckHeld(db, payments, order, api, nowMs, pid = null) {
  const h = pid ? holdFor(order, pid) : openHolds(order).find((x) => x.approval?.status === 'requested'), at = new Date(nowMs).toISOString();
  if (!h || h.status !== 'open' || h.approval?.status !== 'requested') return 0;
  const p = paymentsOf(order).find((x) => x.id === h.paymentId);
  const refuse = (text) => {
    h.approval.status = 'refused'; h.approval.checkedAt = at; h.approval.result = text.slice(0, 300);
    flagOwner(db, order, 'nowpayments_held_recheck_refused', 'Order ' + order.id + ' (payment ' + h.paymentId + '): your credit was not applied because ' + text + ' The payment stays held: look at it in NOWPayments, then refuse it or request the credit again.');
    return 0;
  };
  if (!api) return refuse('NOWPayments no longer knows this payment, so it cannot be verified.');
  if (String(api.payment_status || '') !== 'finished') return refuse('NOWPayments now reports it as ' + String(api.payment_status || 'unknown').slice(0, 30) + '.');
  const changed = RECHECK_FIELDS.filter((f) => !sameField(api[f], h.api[f]));
  if (changed.length) return refuse('it changed since it was held (' + changed.join(', ') + ').');
  if (order.status !== 'created') return refuse('the order is no longer waiting for payment (' + order.status + ').');
  const d = decide(order, h.paymentId, api);
  if (!d.credit) return refuse('it no longer passes the checks (' + String(d.review || d.wait || d.fail || 'not creditable').slice(0, 120) + ').');
  if (!p || !creditPayment(db, payments, order, p, h.paymentId, api, d, nowMs)) return refuse('it could not be credited (' + String(p?.review || 'refused').slice(0, 120) + ').');
  h.status = 'credited'; h.approval.status = 'done'; h.approval.checkedAt = at;
  h.decision = { at, byUserId: h.approval.byUserId, reason: h.approval.reason, recheckedAt: at };
  const actor = (db.users || []).find((u) => u.id === h.approval.byUserId) || { id: h.approval.byUserId, username: 'owner' };
  ownerAudit(db, actor, 'held_credited', order, h.approval.reason, { status: 'open' }, { status: 'credited', paymentId: h.paymentId, why: h.why || 'shortfall', shortfallCents: h.fee?.shortfallCents ?? null, recheckedWithNowPayments: true });
  return 1;
}
// A payment whose notification never arrived (the buyer says they paid): the owner adds its
// payment id from the NOWPayments dashboard and the job checks it like any other. The id adds
// nothing by itself: NOWPayments' answer must still name this order, invoice, price and coin.
function addPaymentId(db, actor, orderId, paymentId, reason) {
  if (!isOwner(actor)) return { error: 'Only the owner can add a payment id.' };
  const o = npOrder(db, orderId);
  if (!o) return { error: 'NOWPayments order not found.' };
  const pid = String(paymentId || '').trim();
  if (!PID.test(pid)) return { error: 'Enter the payment id from NOWPayments (digits only).' };
  if (paymentsOf(o).some((p) => p.id === pid)) return { error: 'That payment is already known for this order.' };
  if (pOrders(db).some((x) => paymentsOf(x).some((p) => p.id === pid))) return { error: 'That payment id belongs to another order.' };
  const why = cleanReason(reason);
  if (why.length < 10) return { error: 'Write why (at least 10 characters).' };
  const p = paymentRecord(o, pid);
  p.addedBy = actor.id;
  ownerAudit(db, actor, 'payment_added', o, why, null, { paymentId: pid });
  return { ok: true, order: o };
}
// For Admin → Finance.
function view(db) {
  const all = pOrders(db);
  const waiting = unsettled(db).map((o) => ({ order: o, why: settleStop(o) }));
  const refundable = all.filter((o) => REFUNDABLE.includes(o.status) && o.nowpayments.creditedPaymentId).slice(-50).reverse();
  const open = all.filter((o) => o.status === 'created').slice(-50).reverse();
  const owedAll = all.flatMap((o) => owedOf(o).map((x) => ({ order: o, owed: x })));
  const owedOpen = owedAll.filter((r) => r.owed.status === 'open');
  const owedDone = owedAll.filter((r) => r.owed.status !== 'open').slice(-20).reverse();
  const totals = {};
  for (const r of owedOpen) totals[r.owed.coin] = (totals[r.owed.coin] || 0n) + (units(r.owed.amount) ?? 0n);
  const held = all.flatMap((o) => openHolds(o).map((hold) => ({ order: o, hold })));
  return { waiting, refundable, open, held, owedOpen, owedDone, owedTotals: Object.entries(totals).map(([c, u]) => unitsText(u) + ' ' + c), proofReady: Object.fromEntries(COINS.map((k) => [k.id, proofReady(k.id)])), settledBookedCents: require('./journal').balance(db, 'provider:nowpayments:settled'), clearingBookedCents: require('./journal').balance(db, 'provider:nowpayments:clearing') };
}
// Coin owed back to payers (open), for one coin: in TokenBlox's wallet, but not TokenBlox's money.
function owedCoin(db, id) {
  let sum = 0n;
  for (const o of pOrders(db)) for (const x of owedOf(o)) if (x.status === 'open' && x.coin === id) sum += units(x.amount) ?? 0n;
  return sum;
}

function flagOwner(db, order, type, detail) {
  const f = require('./financeAdmin').ensure(db);
  f.riskFlags = Array.isArray(f.riskFlags) ? f.riskFlags : [];
  if (f.riskFlags.some((x) => x.type === type && x.detail === detail)) return;
  f.riskFlags.push({ id: require('./store').id('risk'), userId: order.userId, type, detail, createdAt: new Date().toISOString() });
  require('./security').logEvent(db, { type: 'finance_' + type, severity: 'high', userId: order.userId, detail });
}

module.exports = { priceReference, checkoutEstimate, addEstimate, lastEstimateAt, COINS, WAITING, FAILED, STATUSES, OWED_KINDS, REUSE_MS, FAIL_AFTER_MS, config, configured, enabled, live, allowedFor, ownerBypass, coin, coinByCode, WALLET_VARS, walletAddress, walletSource, walletReport, availableCoins, walletProblem, txidOk, txidHelp, sameHash, units, unitsText, decimalText, parseExact, ipnUrl, invoiceParams, createInvoice, openInvoice, pageUrl, getPayment, refreshMinimum, knownMinimum, setMinimumForTests, belowMinimum, minimumRefusal, minimumText, sign, verifySignature, receiveIpn, notices, paymentsOf, owedOf, owedCoin, decide, feeOf, proofReady, prove, sync, settleStop, view, recordManualRefund, resolveFee, confirmReceived, allowAgain, recordOwedReturned, addPaymentId, decideHeld, recheckHeld, holdsOf, openHolds, holdFor };
