'use strict';
// NOWPayments (lib/nowpayments.js): the pieces on their own. No network, no real money:
// stand-ins answer for api.nowpayments.io and for two Bitcoin APIs, and data/db.json is never touched.
//   1. Configuration: nothing on without the keys and PUBLIC_URL; production ignores the test API
//      address and needs https; the payout wallets are checked.
//   2. Amounts: exact decimal text from JSON (exponents, many decimals), no floating point.
//   3. Notification signatures: NOWPayments' Node, PHP and Python spellings are accepted with the
//      secret; a wrong secret, a changed body, a missing or malformed header are refused.
//   4. Notifications: refused before anything is recorded when unsigned or from an address outside
//      NOWPAYMENTS_IPN_IPS; withdrawal notifications are ignored; unknown orders are refused;
//      duplicates are recognised; nothing is ever credited from a notification.
//   5. The invoice: refused when NOWPayments answers with another host, order or coin; the API key
//      never appears in an error; the minimum amount refuses a package below it.
//   6. Deciding: every status and every mismatch (pure).
//   7. Customer-paid fees: TokenBlox's cost is nothing when the full price arrives; anything
//      forwarded short of the price is TokenBlox's cost, measured exactly and never hidden.
//   8. Bitcoin settlement proof on two APIs (verified, waiting, refused, a payout shared by two
//      orders, a payout too small for the orders that name it).
//   9. The job: one run at a time; a payment unfinished after 7 days goes to the owner once.
//  10. Owner tools refuse anyone else, and check their input.
//  11. Holdings read NOWPayments' payout wallets and leave out money owed back.
//  12. Customer-paid fees end to end, Bitcoin and USDT ERC-20 each on its own: a $10 package is
//      paid as $10 plus every fee, credits exactly 10 Tokens, and settles at exactly $10 once the
//      $10 is proven to have reached the wallet on its chain; the buyer's fees never touch the
//      books; a payment short of the fees buys nothing; a shortfall NOWPayments forwards is booked
//      as a provider fee and the owner is told.
//
//   node scripts/nowpayments-smoke.js
const crypto = require('crypto');
const assert = require('node:assert/strict');

const API_KEY = 'np-smoke-key-' + crypto.randomBytes(8).toString('hex');
const IPN = 'np-smoke-ipn-' + crypto.randomBytes(8).toString('hex');
process.env.LEDGER_SECRET = process.env.LEDGER_SECRET || 'np-smoke-ledger-key-0123456789abcdef';
process.env.PF_QUIET_SECURITY_LOG = '1';
for (const k of ['NODE_ENV', 'NOWPAYMENTS_API_KEY', 'NOWPAYMENTS_IPN_SECRET', 'NOWPAYMENTS_PUBLIC', 'NOWPAYMENTS_OWNER_TEST', 'NOWPAYMENTS_API_BASE', 'NOWPAYMENTS_IPN_IPS', 'NOWPAYMENTS_BTC_ADDRESS', 'NOWPAYMENTS_USDT_ADDRESS', 'PUBLIC_URL', 'ETH_RPC_URL', 'ETH_RPC_URL_2', 'BTC_API_URL', 'BTC_API_URL_2', 'TOKENBLOX_SANDBOX', 'TESTPAY_WEBHOOK_SECRET', 'RESERVE_USDT_ADDRESSES', 'RESERVE_BTC_ADDRESSES', 'PAYOUT_FROM_ADDRESS', 'PAYOUT_BTC_FROM_ADDRESSES']) delete process.env[k];

const store = require('../lib/store');
const np = require('../lib/nowpayments');
const payments = require('../lib/payments');
const journal = require('../lib/journal');
const finance = require('../lib/finance');
const economy = require('../lib/economy');
const help = require('./helpers/nowpayments-api');

let checks = 0;
const ok = (c, m) => { assert.ok(c, m); checks++; };
const eq = (a, b, m) => { assert.deepEqual(a, b, m); checks++; };
const DAY = 86400000;
const person = (n, username, extra = {}) => ({ id: 'usr_00000000000000' + String(n).padStart(2, '0'), username, displayName: username, discordId: '96000000000000' + String(n).padStart(4, '0'), accountStanding: 'good', connections: { roblox: { connected: true, userId: String(82000 + n), username: username + 'RBX' } }, onboarding: { completedAt: new Date(Date.now() - 30 * DAY).toISOString() }, createdAt: new Date(Date.now() - 40 * DAY).toISOString(), ...extra });
const OWNER = person(1, 'Boss', { isAdmin: true, staffRole: 'owner' });
const ALPHA = person(11, 'Alpha');
const NP_BTC = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq';
const NP_USDT = '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359';
const on = () => Object.assign(process.env, { NOWPAYMENTS_API_KEY: API_KEY, NOWPAYMENTS_IPN_SECRET: IPN, NOWPAYMENTS_PUBLIC: '1', PUBLIC_URL: 'https://tokenblox.example', NOWPAYMENTS_BTC_ADDRESS: NP_BTC, NOWPAYMENTS_USDT_ADDRESS: NP_USDT });
function world() {
  const db = store.defaultDb();
  db.users = [structuredClone(OWNER), structuredClone(ALPHA)];
  store.normalizeDb(db);
  db.settings.finance = { ...(db.settings.finance || {}), packages: [{ id: 'pkg_10', priceCents: 1299, tokens: 1000, bonusTokens: 0, active: true }], tokenSalesEnabled: true };
  return db;
}
const U = (db, u) => db.users.find((x) => x.id === u.id);
// An order with an invoice, made the way the checkout makes it (Token sales are faked open).
async function order(db, api, coin = 'USDT') {
  const fa = require('../lib/financeAdmin'), real = fa.tokenSalesActive;
  fa.tokenSalesActive = () => true;
  try {
    const r = payments.createOrder(db, U(db, ALPHA), { packageId: 'pkg_10', providerName: 'nowpayments', coin, termsVersion: 'test' });
    assert.ok(r.order, JSON.stringify(r));
    const inv = await np.createInvoice(r.order, U(db, ALPHA), { fetchImpl: api.fetchImpl });
    assert.ok(inv.record, JSON.stringify(inv));
    r.order.nowpayments = inv.record;
    return r.order;
  } finally { fa.tokenSalesActive = real; }
}
const ipn = (db, rec, headers = null, ip = '127.0.0.1') => { const n = help.notification(rec, IPN); return np.receiveIpn(db, n.raw, headers || n.headers, ip); };

(async () => {
  // ---------------- 1. configuration ----------------
  {
    ok(!np.configured() && !np.enabled() && !np.live(), 'off without keys');
    process.env.NOWPAYMENTS_API_KEY = API_KEY;
    ok(!np.configured(), 'the API key alone is not enough');
    process.env.NOWPAYMENTS_IPN_SECRET = IPN;
    ok(!np.configured(), 'nor without PUBLIC_URL');
    process.env.PUBLIC_URL = 'http://tokenblox.example';
    ok(np.configured() && !np.enabled(), 'configured, but switched off until NOWPAYMENTS_PUBLIC or NOWPAYMENTS_OWNER_TEST');
    process.env.NODE_ENV = 'production';
    ok(!np.configured(), 'production needs an https PUBLIC_URL');
    process.env.PUBLIC_URL = 'https://tokenblox.example';
    process.env.NOWPAYMENTS_API_BASE = 'http://127.0.0.1:1/v1';
    eq(np.config().apiBase, 'https://api.nowpayments.io/v1', 'production ignores NOWPAYMENTS_API_BASE');
    delete process.env.NODE_ENV;
    eq(np.config().apiBase, 'http://127.0.0.1:1/v1', 'tests may point it at a stand-in');
    delete process.env.NOWPAYMENTS_API_BASE;
    process.env.NOWPAYMENTS_OWNER_TEST = '1';
    ok(np.enabled() && !np.live(), 'the owner test is never a live provider');
    delete process.env.NOWPAYMENTS_OWNER_TEST;
    eq(np.ipnUrl(), 'https://tokenblox.example/api/payments/webhook/nowpayments', 'the notification address');
    ok(/NOWPAYMENTS_BTC_ADDRESS is not set/.test(np.walletProblem()), 'missing payout wallets are named');
    process.env.NOWPAYMENTS_BTC_ADDRESS = 'bc1qnotanaddress';
    process.env.NOWPAYMENTS_USDT_ADDRESS = '0x5aaeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
    ok(/not a valid Bitcoin/.test(np.walletProblem()) && /not a valid Ethereum/.test(np.walletProblem()), 'a typo in either wallet is caught (the USDT one fails its checksum)');
    on();
    eq([np.walletProblem(), np.walletAddress('BTC'), np.walletAddress('USDT')], ['', NP_BTC, NP_USDT.toLowerCase()], 'valid wallets');
  }

  // ---------------- 2. amounts ----------------
  {
    eq([np.decimalText(1e-7), np.decimalText(1.5e-8), np.decimalText(2e21), np.decimalText('12.990'), np.decimalText(-1), np.decimalText('1,5'), np.decimalText(null)], ['0.0000001', '0.000000015', '2000000000000000000000', '12.990', null, null, null], 'decimal text, exponents expanded, junk refused');
    eq(np.units('0.000000000000000001'), 1n, 'down to 18 decimals');
    eq(np.unitsText(np.units('12.990')), '12.99', 'and back without trailing zeros');
    const exact = np.parseExact('{"a":0.1,"b":12.990000000000001,"c":[1e-7],"d":"x"}');
    eq([exact.a, exact.b, exact.c[0], exact.d], ['0.1', '12.990000000000001', '0.0000001', 'x'], 'JSON numbers keep their exact text');
  }

  // ---------------- 3. signatures ----------------
  {
    const body = { payment_id: 5077125051, payment_status: 'finished', price_amount: 12.99, order_id: 'ord_0000000000000001', fee: { currency: 'usdterc20', depositFee: 0.09853637216235617, serviceFee: 0 }, payment_extra_ids: [5513339153, 1], note: 'Café' };
    const node = help.sigOf(body, IPN);
    ok(np.verifySignature(body, node, IPN), 'NOWPayments\' Node example (arrays become objects) is accepted');
    const sortKeep = (v) => Array.isArray(v) ? v.map(sortKeep) : v && typeof v === 'object' ? Object.keys(v).sort().reduce((o, k) => { o[k] = sortKeep(v[k]); return o; }, {}) : v;
    const php = crypto.createHmac('sha512', IPN).update(JSON.stringify(sortKeep(body)).replace(/[\u007f-￿]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))).digest('hex');
    ok(np.verifySignature(body, php, IPN), 'the PHP / Python spelling (arrays kept, non-ASCII escaped) is accepted');
    ok(np.verifySignature(body, node.toUpperCase(), IPN), 'upper-case hex is the same signature');
    ok(!np.verifySignature(body, help.sigOf(body, 'another-secret-0123456789'), IPN), 'another secret is refused');
    ok(!np.verifySignature({ ...body, price_amount: 1 }, node, IPN), 'a changed body is refused');
    ok(!np.verifySignature(body, '', IPN) && !np.verifySignature(body, 'abc', IPN) && !np.verifySignature(body, node, ''), 'missing or malformed signatures, or no secret, are refused');
    eq(np.sign(body, IPN), crypto.createHmac('sha512', IPN).update(JSON.stringify(sortKeep(body))).digest('hex'), 'TokenBlox\'s own signer sorts keys at every level');
  }

  // ---------------- 4. notifications ----------------
  const api = help.npApi({ apiKey: API_KEY });
  {
    const db = world();
    const o = await order(db, api);
    const rec = api.pay(o, {});
    eq(np.receiveIpn(db, 'not json', { 'x-nowpayments-sig': 'x' }, '1.2.3.4').status, 400, 'not JSON: refused');
    eq(np.receiveIpn(db, JSON.stringify(rec), {}, '1.2.3.4').status, 401, 'unsigned: refused');
    process.env.NOWPAYMENTS_IPN_IPS = '198.51.100.7';
    eq(ipn(db, rec, null, '1.2.3.4').status, 403, 'from an address outside NOWPAYMENTS_IPN_IPS: refused');
    eq(ipn(db, rec, null, '198.51.100.7').status, 200, 'from a listed address: accepted');
    delete process.env.NOWPAYMENTS_IPN_IPS;
    eq(ipn(db, rec).message, 'Already recorded.', 'the same notification again is recognised');
    eq(np.notices(db).filter((n) => n.paymentId === String(rec.payment_id)).length, 1, 'recorded once');
    eq(o.status, 'created', 'a notification never credits by itself');
    eq(ipn(db, { id: '5000000001', batch_withdrawal_id: '1', status: 'FINISHED', currency: 'usdterc20', amount: '50' }).message, 'Ignored.', 'a withdrawal notification is ignored');
    eq(ipn(db, { ...rec, order_id: 'ord_ffffffffffffffff' }).status, 200, 'an unknown order is answered (so NOWPayments does not retry it)');
    eq(np.notices(db).filter((n) => n.orderId === 'ord_ffffffffffffffff').length, 0, 'nothing recorded for it');
    const keep = process.env.NOWPAYMENTS_API_KEY; delete process.env.NOWPAYMENTS_API_KEY;
    eq(ipn(db, rec).status, 404, 'switched off: the address answers 404');
    process.env.NOWPAYMENTS_API_KEY = keep;
  }

  // ---------------- 5. the invoice ----------------
  {
    const db = world();
    const r = payments.createOrder(db, U(db, OWNER), { kind: 'capital', amountCents: 2500, providerName: 'nowpayments', coin: 'BTC', termsVersion: 'owner' });
    ok(r.order, 'an owner deposit: ' + JSON.stringify(r.error));
    const bad = (answer) => np.createInvoice(r.order, U(db, OWNER), { fetchImpl: async () => ({ status: 200, text: async () => JSON.stringify(answer) }) });
    ok(/refused/.test((await bad({ id: '123', invoice_url: 'https://evil.example/pay' })).error), 'an invoice page on another host is refused');
    ok(/another order/.test((await bad({ id: '123', invoice_url: 'https://nowpayments.io/payment/?iid=123', order_id: 'ord_0000000000000000' })).error), 'an answer for another order is refused');
    ok(/another coin/.test((await bad({ id: '123', invoice_url: 'https://nowpayments.io/payment/?iid=123', pay_currency: 'eth' })).error), 'an answer with another coin is refused');
    const leak = await np.createInvoice(r.order, U(db, OWNER), { fetchImpl: async () => ({ status: 401, text: async () => JSON.stringify({ message: 'bad key ' + API_KEY }) }) });
    ok(!leak.error.includes(API_KEY) && /…/.test(leak.error), 'the API key never appears in an error: ' + leak.error);
    const slow = await np.createInvoice(r.order, U(db, OWNER), { fetchImpl: async () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e; } });
    ok(/timeout/.test(slow.error), 'a timeout is reported, nothing stored');
    const good = await np.createInvoice(r.order, U(db, OWNER), { fetchImpl: api.fetchImpl });
    const sent = api.invoices.get(good.record.invoiceId);
    eq([good.record.coin, good.record.payCurrency, sent.price_amount, sent.price_currency, sent.order_description], ['BTC', 'btc', 25, 'usd', 'TokenBlox business deposit ' + r.order.id], 'a deposit invoice in Bitcoin for exactly $25');
    eq([sent.is_fee_paid_by_user, sent.is_fixed_rate, good.record.feePaidByUser], [true, true, true], 'the buyer pays every fee (fee paid by user, which is always fixed rate)');
    eq(np.units(good.record.estimate?.amount), np.units(help.quoteText(2500, 'btc').price), 'the price in Bitcoin without fees (NOWPayments\' estimate) is kept with the invoice');
    ok(/fees paid by the buyer/.test((await bad({ id: '123', invoice_url: 'https://nowpayments.io/payment/?iid=123', is_fee_paid_by_user: false })).error || ''), 'an invoice NOWPayments made without "fee paid by user" is refused');
    const noEstimate = await np.createInvoice(r.order, U(db, OWNER), { fetchImpl: async (url, o2) => (String(url).includes('/estimate') ? { status: 500, text: async () => '{}' } : api.fetchImpl(url, o2)) });
    ok(noEstimate.record && noEstimate.record.estimate === null, 'without NOWPayments\' estimate the invoice is still made (the price check then goes to the owner)');
    api.min.usdterc20 = 15.004;
    eq(await np.refreshMinimum('USDT', { fetchImpl: api.fetchImpl }), 1501, 'the minimum is rounded up to the cent');
    ok(np.belowMinimum({ totalCents: 1299 }, np.knownMinimum('USDT')) && !np.belowMinimum({ totalCents: 1501 }, np.knownMinimum('USDT')), 'a $12.99 order is below it, $15.01 is not');
    ok(np.knownMinimum('USDT', Date.now() + 31 * 60000) === null, 'a minimum older than 30 minutes is read again');
    np.setMinimumForTests('USDT', null); api.min.usdterc20 = 1;
  }

  // ---------------- 6. deciding (pure) ----------------
  {
    const o = { id: 'ord_00000000000000aa', totalCents: 1299, cryptoCoin: 'USDT', nowpayments: { invoiceId: '4500000099' } };
    const base = { payment_id: 6000000099, order_id: o.id, invoice_id: 4500000099, pay_currency: 'usdterc20', price_currency: 'usd', price_amount: '12.99', pay_amount: '12.99', actually_paid: '12.99', payment_status: 'finished', parent_payment_id: null };
    const d = (x, pid = '6000000099', ord = o) => np.decide(ord, pid, { ...base, ...x });
    ok(d({}).credit && d({}).overpaid === 0n, 'finished, exact: credit');
    eq(d({ actually_paid: '13.00' }).overpaid, np.units('0.01'), 'overpaid: credit, the difference owed back');
    for (const s of np.WAITING) ok(d({ payment_status: s }).wait, s + ': wait');
    ok(d({ payment_status: 'expired' }).fail === 'expired' && d({ payment_status: 'failed' }).fail === 'failed', 'expired / failed');
    ok(d({ payment_status: 'partially_paid', actually_paid: '5' }).partial, 'partially paid');
    ok(d({ payment_status: 'refunded' }).refunded, 'refunded');
    ok(d({ payment_status: 'something_new' }).wait, 'an unknown status waits');
    ok(/Underpaid/.test(d({ actually_paid: '12.98' }).review || ''), 'finished but underpaid: review');
    ok(/repeated deposit/.test(d({ parent_payment_id: 6000000001 }).review || ''), 'a repeated deposit: review');
    ok(/another payment/.test(d({}, '6000000098').review || ''), 'an answer for another payment');
    ok(/another order/.test(d({ order_id: 'ord_00000000000000bb' }).review || ''), 'another order');
    ok(/another invoice/.test(d({ invoice_id: 1 }).review || ''), 'another invoice');
    ok(d({ invoice_id: null }).credit, 'a payment without an invoice id (made by the API) still needs everything else');
    ok(/Paid in btc/.test(d({ pay_currency: 'btc' }).review || ''), 'another coin');
    ok(/USD/.test(d({ price_currency: 'eur' }).review || ''), 'another currency');
    ok(/not the order total/.test(d({ price_amount: '12.98' }).review || '') && /not the order total/.test(d({ price_amount: '12.991' }).review || ''), 'another price (to the cent)');
    ok(/amount asked/.test(d({ pay_amount: null }).review || ''), 'no amount asked: review');
    ok(d({}, '6000000099', { ...o, nowpayments: { ...o.nowpayments, creditedPaymentId: '6000000001' } }).extra, 'a second payment for a paid order: owed back');
    ok(d(null).wait === undefined && np.decide(o, '1', null).wait, 'no answer: wait');
  }

  // ---------------- 7. customer-paid fees: TokenBlox's cost ----------------
  {
    const o = { totalCents: 1299, cryptoCoin: 'USDT', nowpayments: { estimate: { amount: '12.99' } } };
    const usdt = (x) => np.feeOf(o, { actually_paid: '14.18485', pay_amount: '14.18485', outcome_amount: '12.99', outcome_currency: 'usdterc20', ...x });
    let f = usdt({});
    eq([f.status, f.feeCents, f.shortfallCents, f.buyerFee], ['ok', 0, 0, '1.19485'], 'the buyer paid 1.19485 USDT of fees on top; the full price arrived: TokenBlox\'s cost is $0');
    f = usdt({ outcome_amount: '13.10' });
    eq([f.feeCents, f.shortfallCents], [0, 0], 'more than the price arriving is never a cost');
    f = usdt({ outcome_amount: '12.89' });
    eq([f.status, f.feeCents, f.shortfallCents, f.shortfall], ['ok', 10, 10, '0.1'], '0.10 USDT short of the price: a 10¢ cost, named as a shortfall');
    f = usdt({ outcome_amount: '12.989999' });
    eq(f.feeCents, 1, 'even a millionth short is counted (rounded up to a cent: the books never show more than arrived)');
    const btc = { totalCents: 1000, cryptoCoin: 'BTC', nowpayments: { estimate: { amount: '0.00016' } } };
    f = np.feeOf(btc, { actually_paid: '0.00016740', pay_amount: '0.00016740', outcome_amount: '0.00015840', outcome_currency: 'btc' });
    eq([f.feeCents, f.shortfall], [10, '0.0000016'], 'Bitcoin: 160 sats of 16,000 short of $10 = 10¢, at the price\'s own rate');
    ok(usdt({ outcome_currency: 'btc' }).status === 'unknown', 'forwarded in another coin: unknown');
    ok(usdt({ outcome_amount: '15' }).status === 'unknown', 'forwarded more than was paid: unknown');
    ok(usdt({ outcome_amount: undefined }).status === 'unknown', 'no forwarded amount: unknown');
    ok(np.feeOf({ ...o, nowpayments: {} }, { actually_paid: '14.18485', pay_amount: '14.18485', outcome_amount: '12.99', outcome_currency: 'usdterc20' }).status === 'unknown', 'no recorded price in the coin: unknown (never assumed)');
  }

  // ---------------- 8. Bitcoin settlement proof ----------------
  {
    const db = world();
    Object.assign(process.env, { BTC_API_URL: 'http://127.0.0.1:1/a', BTC_API_URL_2: 'http://127.0.0.1:1/b' });
    ok(np.proofReady('BTC') && !np.proofReady('USDT'), 'Bitcoin proof is ready with two APIs (USDT needs ETH_RPC_URL)');
    const chainTx = new Map(); let tip = 900100; let onlyA = false;
    const btcFetch = async (url) => {
      const u = new URL(url), which = u.pathname.startsWith('/b') ? 'b' : 'a', p = u.pathname.slice(2);
      const res = (status, body) => ({ ok: status === 200, status, json: async () => body, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });
      if (p === '/blocks/tip/height') return res(200, String(tip));
      const m = p.match(/^\/tx\/([0-9a-f]{64})$/);
      if (m) { const t = chainTx.get(m[1]); return t && !(onlyA && which === 'b') ? res(200, t) : res(404, 'Transaction not found'); }
      return res(404, 'not found');
    };
    const btcTx = (txid, outs, { confirmed = true, height = 900000 } = {}) => chainTx.set(txid, { txid, vin: [{ txid: 'aa'.repeat(32), vout: 0, prevout: { scriptpubkey_address: 'bc1qnowpaymentshot', value: 999999 } }], vout: outs.map(([a, v]) => ({ scriptpubkey_address: a, scriptpubkey_type: 'v0_p2wpkh', value: v })), fee: 500, status: confirmed ? { confirmed: true, block_height: height, block_hash: 'bb'.repeat(32), block_time: Math.floor(Date.now() / 1000) } : { confirmed: false } });
    const runSync = (nowMs) => np.sync(() => db, () => {}, { fetchImpl: async (url, opts) => (String(url).startsWith('http://127.0.0.1:1/') ? btcFetch(url, opts) : api.fetchImpl(url, opts)), nowMs });
    let t = Date.now();
    const later = () => (t += 3 * 60000);
    const o1 = await order(db, api, 'BTC');
    const p1 = api.pay(o1, {});
    ipn(db, p1);
    onlyA = true;
    btcTx(p1.payout_hash, [[NP_BTC, Math.round(p1.outcome_amount * 1e8)], ['bc1qchange', 1000]]);
    await runSync(later());
    eq(o1.status, 'captured', 'credited once NOWPayments\' API says finished');
    ok(!o1.settledAt && /not on Bitcoin yet/.test(o1.nowpayments.proof?.reason || ''), 'not settled while only one API knows the payout');
    onlyA = false;
    await runSync(later());
    ok(o1.settledAt, 'settled when both APIs agree and it has enough confirmations: ' + JSON.stringify(o1.nowpayments.proof));
    // Not enough confirmations yet.
    const o2 = await order(db, api, 'BTC');
    const p2 = api.pay(o2, {});
    ipn(db, p2);
    btcTx(p2.payout_hash, [[NP_BTC, Math.round(p2.outcome_amount * 1e8)]], { height: tip });
    await runSync(later());
    ok(!o2.settledAt && /1 of 3 confirmations/.test(o2.nowpayments.proof?.reason || ''), 'waits for 3 confirmations: ' + o2.nowpayments.proof?.reason);
    tip += 2;
    await runSync(later());
    ok(o2.settledAt, 'then settles');
    // A payout to someone else is refused and set aside for the owner.
    const o3 = await order(db, api, 'BTC');
    const p3 = api.pay(o3, {});
    ipn(db, p3);
    btcTx(p3.payout_hash, [['bc1qsomeoneelse', 99999]]);
    await runSync(later());
    ok(!o3.settledAt && /pays nothing to TokenBlox's wallet/.test(o3.nowpayments.settleBlocked?.reason || ''), 'a payout that misses the wallet is set aside');
    eq(np.settleStop(o3), 'blocked', 'until the owner looks at it');
    // One payout transaction for two payments: enough for both settles both; too little settles neither.
    // (The second order is made after the first one's payment arrived: before that, buying the
    // same package again goes back to the first order's invoice.)
    const o4 = await order(db, api, 'BTC');
    const p4 = api.pay(o4, {});
    ipn(db, p4);
    const o5 = await order(db, api, 'BTC');
    ok(o5 !== o4, 'a new order once the first one\'s payment is under way');
    const p5 = api.pay(o5, {});
    p5.payout_hash = p4.payout_hash;
    ipn(db, p5);
    btcTx(p4.payout_hash, [[NP_BTC, Math.round(p4.outcome_amount * 1e8) + Math.round(p5.outcome_amount * 1e8) - 1]]);
    await runSync(later());
    ok(!o4.settledAt && !o5.settledAt && /less than NOWPayments reported/.test(o4.nowpayments.settleBlocked?.reason || ''), 'a shared payout too small for both: neither settles');
    btcTx(p4.payout_hash, [[NP_BTC, Math.round(p4.outcome_amount * 1e8) + Math.round(p5.outcome_amount * 1e8)]]);
    ok(np.allowAgain(db, U(db, OWNER), o4.id, 'NOWPayments corrected the batch').ok && np.allowAgain(db, U(db, OWNER), o5.id, 'NOWPayments corrected the batch').ok, 'the owner lets them be checked again');
    await runSync(later());
    ok(o4.settledAt && o5.settledAt, 'a shared payout that covers both settles both');
    eq(journal.verify(db), [], 'the books balance');
    eq(economy.backingIssues(db), [], 'backing holds');
    delete process.env.BTC_API_URL; delete process.env.BTC_API_URL_2;
  }

  // ---------------- 9. the job ----------------
  {
    const db = world();
    const o = await order(db, api);
    const p = api.pay(o, { status: 'waiting', paid: '0' });
    ipn(db, p);
    let slowCalls = 0;
    const slow = async (url, opts) => { slowCalls++; await new Promise((r) => setTimeout(r, 50)); return api.fetchImpl(url, opts); };
    const [a, b] = await Promise.all([np.sync(() => db, () => {}, { fetchImpl: slow }), np.sync(() => db, () => {}, { fetchImpl: slow })]);
    ok(a.busy !== b.busy && (a.busy || b.busy), 'one run at a time: the second finds the first busy');
    await np.sync(() => db, () => {}, { fetchImpl: api.fetchImpl, nowMs: Date.now() + 8 * DAY });
    ok(np.paymentsOf(o)[0].stale && (db.finance.riskFlags || []).filter((f) => f.type === 'nowpayments_review' && /within 7 days/.test(f.detail)).length === 1, 'a payment unfinished after 7 days goes to the owner, once');
    await np.sync(() => db, () => {}, { fetchImpl: api.fetchImpl, nowMs: Date.now() + 9 * DAY });
    eq((db.finance.riskFlags || []).filter((f) => /within 7 days/.test(f.detail)).length, 1, 'and is not asked about again');
    eq(o.status, 'failed', 'its order ended');
  }

  // ---------------- 10. owner tools ----------------
  {
    const db = world();
    const o = await order(db, api);
    const owner = U(db, OWNER), alpha = U(db, ALPHA);
    for (const [name, call] of [['refund', () => np.recordManualRefund(db, alpha, o.id, 'a reason that is long enough')], ['fee', () => np.resolveFee(db, alpha, o.id, '0.10', 'a reason that is long enough')], ['received', () => np.confirmReceived(db, alpha, o.id, '0x' + '1'.repeat(64), 'a reason that is long enough')], ['allow', () => np.allowAgain(db, alpha, o.id, 'a reason that is long enough')], ['returned', () => np.recordOwedReturned(db, alpha, o.id, 'owe_x', '0x' + '1'.repeat(64), 'a reason that is long enough')], ['payment', () => np.addPaymentId(db, alpha, o.id, '123', 'a reason that is long enough')]]) ok(/Only the owner/.test(call().error || ''), name + ': only the owner');
    ok(/digits/.test(np.addPaymentId(db, owner, o.id, '12a', 'a reason that is long enough').error || ''), 'a payment id is digits');
    ok(/10 characters/.test(np.addPaymentId(db, owner, o.id, '123', 'short').error || ''), 'a reason is required');
    ok(/not waiting to settle/.test(np.confirmReceived(db, owner, o.id, '0x' + '1'.repeat(64), 'a reason that is long enough').error || ''), 'an unpaid order cannot be confirmed');
    ok(/Only a paid order/.test(np.recordManualRefund(db, owner, o.id, 'a reason that is long enough').error || '') || /not found/.test(np.recordManualRefund(db, owner, o.id, 'a reason that is long enough').error || ''), 'an unpaid order cannot be refunded');
    ok(np.addPaymentId(db, owner, o.id, '123', 'Buyer sent the id from their wallet page').ok, 'the owner adds a payment id');
    ok(/already known/.test(np.addPaymentId(db, owner, o.id, '123', 'Buyer sent the id again').error || ''), 'once');
    ok(db.auditLog.some((a) => a.action === 'finance_nowpayments_payment_added'), 'audited');
    await np.sync(() => db, () => {}, { fetchImpl: api.fetchImpl });
    eq(o.status, 'created', 'an id NOWPayments does not know credits nothing');
    // Keys removed later: a payment already credited still settles once the owner confirms it.
    const paid = await order(db, api);
    ipn(db, api.pay(paid, {}));
    await np.sync(() => db, () => {}, { fetchImpl: api.fetchImpl, nowMs: Date.now() + 5 * 60000 });
    eq([paid.status, np.settleStop(paid)], ['captured', 'manual'], 'credited; no blockchain check set up');
    const keep = process.env.NOWPAYMENTS_API_KEY; delete process.env.NOWPAYMENTS_API_KEY;
    ok(np.confirmReceived(db, owner, paid.id, '0x' + 'ab'.repeat(32), 'Checked the USDT wallet on Etherscan').ok, 'the owner confirms it reached the wallet');
    let asked = 0;
    await np.sync(() => db, () => {}, { fetchImpl: async (u, o2) => { asked++; return api.fetchImpl(u, o2); }, nowMs: Date.now() + 10 * 60000 });
    ok(paid.settledAt && asked === 0, 'it settles with NOWPayments switched off, and NOWPayments is not asked');
    process.env.NOWPAYMENTS_API_KEY = keep;
  }

  // ---------------- 11. holdings ----------------
  {
    const holdings = require('../lib/holdings');
    eq(holdings.sources(), [], 'nothing to read without on-chain checks');
    process.env.ETH_RPC_URL = 'https://eth.example/v2/key';
    eq(holdings.sources(), ['usdt_wallets'], 'NOWPayments\' USDT wallet is read once Ethereum is set up (no payout wallet needed)');
    delete process.env.ETH_RPC_URL;
    ok(!JSON.stringify(holdings.LABELS).includes('Plisio'), 'Plisio\'s balance is no longer a source');
  }

  // ---------------- 12. customer-paid fees end to end, each coin on its own ----------------
  for (const id of ['BTC', 'USDT']) {
    const db = world();
    db.settings.finance.packages = [{ id: 'pkg_10', priceCents: 1000, tokens: 1000, bonusTokens: 0, active: true }];
    const code = id === 'BTC' ? 'btc' : 'usdterc20', q = help.quoteText(1000, code), coinName = id === 'BTC' ? 'Bitcoin' : 'USDT';
    // The blockchain each coin settles on (stand-ins: two Bitcoin APIs; one Ethereum node).
    const chain = new Map();
    const res = (status, body) => ({ ok: status === 200, status, json: async () => body, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });
    const realFetch = globalThis.fetch;
    const usdtCheck = require('../lib/usdtCheck');
    globalThis.fetch = async (url, opts = {}) => {
      const u = new URL(url);
      if (u.host === '127.0.0.1:2') {
        const { id: rid, method, params } = JSON.parse(opts.body);
        const t = chain.get(String(params?.[0] || '').toLowerCase());
        const result = method === 'eth_chainId' ? '0x1' : method === 'eth_blockNumber' ? '0x' + (1000).toString(16) : method === 'eth_getTransactionReceipt' ? (t ? t.receipt : null) : method === 'eth_getBlockByNumber' ? { number: params[0], timestamp: '0x' + Math.floor(Date.now() / 1000).toString(16) } : null;
        return res(200, { jsonrpc: '2.0', id: rid, result });
      }
      if (u.host === '127.0.0.1:1') {
        const p = u.pathname.slice(2);
        if (p === '/blocks/tip/height') return res(200, '900100');
        const m = p.match(/^\/tx\/([0-9a-f]{64})$/);
        return m && chain.get(m[1]) ? res(200, chain.get(m[1])) : res(404, 'Transaction not found');
      }
      return realFetch(url, opts);
    };
    Object.assign(process.env, { BTC_API_URL: 'http://127.0.0.1:1/a', BTC_API_URL_2: 'http://127.0.0.1:1/b', ETH_RPC_URL: 'http://127.0.0.1:2/' });
    // NOWPayments' payout reaches the wallet with exactly what it reported forwarding.
    const toWallet = (rec) => {
      if (id === 'BTC') chain.set(rec.payout_hash, { txid: rec.payout_hash, vin: [{ txid: 'aa'.repeat(32), vout: 0, prevout: { scriptpubkey_address: 'bc1qnowpaymentshot', value: 99999999 } }], vout: [{ scriptpubkey_address: NP_BTC, scriptpubkey_type: 'v0_p2wpkh', value: Number(np.units(String(rec.outcome_amount)) / 10n ** 10n) }], fee: 300, status: { confirmed: true, block_height: 900000, block_hash: 'bb'.repeat(32), block_time: Math.floor(Date.now() / 1000) } });
      else chain.set(rec.payout_hash.toLowerCase(), { receipt: { transactionHash: rec.payout_hash, status: '0x1', blockNumber: '0x' + (980).toString(16), logs: [{ address: usdtCheck.USDT_CONTRACT, topics: [usdtCheck.TRANSFER_TOPIC, usdtCheck.topicFor('0x' + '22'.repeat(20)), usdtCheck.topicFor(NP_USDT)], data: '0x' + (np.units(String(rec.outcome_amount)) / 10n ** 12n).toString(16).padStart(64, '0'), removed: false }] } });
    };
    const sync = (mins) => np.sync(() => db, () => {}, { fetchImpl: (url, o2) => (String(url).startsWith('http://127.0.0.1:1/') ? globalThis.fetch(url, o2) : api.fetchImpl(url, o2)), nowMs: Date.now() + mins * 60000 });
    try {
      ok(np.proofReady(id), coinName + ': the settlement check reads its chain');
      // The pop-up and the order page say who pays the fees before anything is sent.
      const pop = String(require('../lib/v9html').tokenPopup(db, U(db, ALPHA)));
      const o = await order(db, api, id);
      const page = String(require('../lib/paymenthtml').orderPage(db, U(db, ALPHA), o));
      ok(/plus every fee/.test(page) && page.includes(q.price.replace(/0+$/, '').replace(/\.$/, '')) && /service fee \(1\.5% for these payments\) and the network fees/.test(page) && /You get<\/dt><dd>10 Tokens/.test(page), coinName + ': before paying, the order page shows the price in the coin, that NOWPayments\' fee and the network fees come on top, and exactly 10 Tokens');
      ok(/every fee/.test(pop) || !/pay-crypto-note/.test(pop), 'the Buy pop-up says the buyer pays every fee (when crypto is offered)');
      eq(o.totalCents, 1000, coinName + ': the order is $10, with no surcharge from TokenBlox');
      // Paid the price but not the fees: nothing is credited.
      const shortOfFees = api.pay(o, { paid: q.price });
      ipn(db, shortOfFees);
      await sync(3);
      eq([o.status, finance.poolBalances(db, ALPHA.id).funded + finance.poolBalances(db, ALPHA.id).funded_pending], ['created', 0], coinName + ': the price without the fees buys no Tokens');
      // The full total (price + service fee + network fee).
      const o2 = await order(db, api, id);
      const rec = api.pay(o2, {});
      eq([np.units(String(rec.pay_amount)), np.units(String(rec.outcome_amount))], [np.units(q.total), np.units(q.price)], coinName + ': the buyer is asked ' + q.total + ' (price ' + q.price + ' + fee ' + q.service + ' + network ' + q.network + '); the price is forwarded');
      ipn(db, rec);
      toWallet(rec);
      await sync(6);
      eq([o2.status, finance.poolBalances(db, ALPHA.id).funded, finance.poolBalances(db, ALPHA.id).funded_pending], ['cleared', 1000, 0], coinName + ': exactly 10 Tokens, settled and usable');
      ok(o2.settledAt && o2.nowpayments.proof?.state === 'verified', coinName + ': settled only after the $10 was proven on its chain: ' + o2.nowpayments.proof?.reason);
      eq([o2.nowpayments.fee.feeCents, o2.nowpayments.fee.buyerFee], [0, np.unitsText(np.units(q.total) - np.units(q.price))], coinName + ': TokenBlox\'s cost $0; the buyer\'s fees are recorded as the buyer\'s');
      eq([journal.balance(db, 'provider:nowpayments:settled'), journal.balance(db, 'provider:nowpayments:clearing'), journal.balance(db, 'expense:provider_fees')], [1000, 0, 0], coinName + ': TokenBlox received exactly $10; no fee is booked against it');
      const sold = journal.journal(db).filter((e) => e.refs?.orderId === o2.id);
      ok(sold.every((e) => !(e.lines || []).some((l) => /fee/.test(l.account))), coinName + ': no fee line anywhere in this sale\'s entries');
      const view = String(require('../lib/paymenthtml').orderPage(db, U(db, ALPHA), o2));
      ok(view.includes(String(rec.pay_amount)) && /price plus fees/.test(view) && /: NOWPayments&#39;? ?service fee|NOWPayments' service fee and the network fees/.test(view), coinName + ': after paying, the order page shows the total sent and the fees in it');
      // NOWPayments forwards less than the price: TokenBlox's cost, booked openly, owner told.
      const o3 = await order(db, api, id);
      const shortRec = api.pay(o3, { shortfall: id === 'BTC' ? '0.00000160' : '0.100000' });
      ipn(db, shortRec);
      toWallet(shortRec);
      await sync(9);
      eq([o3.status, o3.nowpayments.fee.shortfallCents], ['cleared', 10], coinName + ': the buyer paid in full, so the Tokens are theirs; 10¢ of the price did not arrive');
      ok((db.finance.riskFlags || []).some((x) => x.type === 'nowpayments_fee_shortfall' && x.detail.includes(o3.id)), coinName + ': the owner is told');
      eq([journal.balance(db, 'provider:nowpayments:settled'), journal.balance(db, 'expense:provider_fees')], [1990, 10], coinName + ': settled money is what really arrived ($9.90); the 10¢ is a visible provider fee, never hidden');
      eq(journal.verify(db), [], coinName + ': the books balance');
      eq(economy.backingIssues(db), [], coinName + ': every Token is backed');
    } finally {
      globalThis.fetch = realFetch;
      for (const k of ['BTC_API_URL', 'BTC_API_URL_2', 'ETH_RPC_URL']) delete process.env[k];
    }
  }

  eq(finance.poolIssues(world()), [], 'pools fine');
  console.log('TokenBlox NOWPayments checks passed (' + checks + ' checks)');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
