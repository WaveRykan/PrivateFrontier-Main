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
//   7. NOWPayments' fee from its own figures, and when it is unknown.
//   8. Bitcoin settlement proof on two APIs (verified, waiting, refused, a payout shared by two
//      orders, a payout too small for the orders that name it).
//   9. The job: one run at a time; a payment unfinished after 7 days goes to the owner once.
//  10. Owner tools refuse anyone else, and check their input.
//  11. Holdings read NOWPayments' payout wallets and leave out money owed back.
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
    eq([good.record.coin, good.record.payCurrency, api.invoices.get(good.record.invoiceId).price_amount, api.invoices.get(good.record.invoiceId).order_description], ['BTC', 'btc', 25, 'TokenBlox business deposit ' + r.order.id], 'a deposit invoice in Bitcoin for exactly $25');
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

  // ---------------- 7. the fee ----------------
  {
    const o = { totalCents: 1299, cryptoCoin: 'USDT' };
    eq(np.feeOf(o, { actually_paid: '12.99', pay_amount: '12.99', outcome_amount: '12.89', outcome_currency: 'usdterc20' }).feeCents, 10, '0.10 USDT kept of 12.99 = 10¢');
    eq(np.feeOf({ totalCents: 5000, cryptoCoin: 'BTC' }, { actually_paid: '0.0008', pay_amount: '0.0008', outcome_amount: '0.000792', outcome_currency: 'btc' }).feeCents, 50, '1% kept of $50 in BTC = 50¢');
    eq(np.feeOf(o, { actually_paid: '20', pay_amount: '12.99', outcome_amount: '19.90', outcome_currency: 'usdterc20' }).feeCents, 10, 'an overpayment does not change the fee');
    ok(np.feeOf(o, { actually_paid: '12.99', pay_amount: '12.99', outcome_amount: '12.89', outcome_currency: 'btc' }).status === 'unknown', 'forwarded in another coin: unknown');
    ok(np.feeOf(o, { actually_paid: '12.99', pay_amount: '12.99', outcome_amount: '13', outcome_currency: 'usdterc20' }).status === 'unknown', 'forwarded more than paid: unknown');
    ok(np.feeOf(o, { actually_paid: '12.99', pay_amount: '12.99', outcome_currency: 'usdterc20' }).status === 'unknown', 'no forwarded amount: unknown');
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

  eq(finance.poolIssues(world()), [], 'pools fine');
  console.log('TokenBlox NOWPayments checks passed (' + checks + ' checks)');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
