'use strict';
// NOWPayments (lib/nowpayments.js): the pieces on their own, for all five payment options (BTC,
// USDT ERC-20, SOL, USDC on Solana, USDT on Solana). No network, no real money: stand-ins answer
// for api.nowpayments.io, two Bitcoin APIs, an Ethereum node and Helius (Solana), and data/db.json
// is never touched.
//   1. Configuration: nothing on without the keys and PUBLIC_URL; production ignores the test API
//      address and needs https; the payout wallets are checked per coin (the Railway variable names,
//      the shared Solana fallback, a Solana token account or mint refused), and a coin without a
//      wallet is never offered or ordered.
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
//  12. Customer-paid fees end to end, each of the five options on its own: a $10 package is paid
//      as $10 plus every fee, credits exactly 10 Tokens, and settles at exactly $10 once the $10 is
//      proven to have reached the wallet on its chain; the buyer's fees never touch the books; a
//      payment short of the fees buys nothing; a shortfall NOWPayments forwards is booked as a
//      provider fee and the owner is told; repeated notifications and job runs never credit twice.
//  13. Solana proof on its own (lib/solCheck.js, Helius only): mainnet, finalized in both of
//      Helius' answers, the exact mint, the wallet as owner; a look-alike token, USDT paid for a
//      USDC order, another owner, a failed or unfinalized transaction, Helius down or not on
//      mainnet, answers that disagree, an old transaction or a malformed signature never settle.
//      Paying on the wrong network (USDT ERC-20 for a USDT-on-Solana order) is never credited and is
//      owed back in the coin really paid.
//  14. Holdings read the Solana wallet (SOL at the lower price, USDC and USDT of their mints) and
//      leave out money owed back.
//  15. Partly paid, then finished (review finding): the amount first owed back is closed when the
//      payment completes and is credited, follows what arrived meanwhile, is never owed twice, and
//      a payment whose money was already returned is never credited.
//  16. Strict hold when the fees or figures cannot be verified (fees not on top, NOWPayments
//      saying the buyer did not pay them, a missing forwarded amount, no recorded price): nothing
//      is credited, the hold keeps the answer and figures; the owner's credit is checked again with
//      NOWPayments and refused when the payment changed, was refunded or is unknown, waits when
//      NOWPayments does not answer, and credits only an unchanged, finished payment.
//  17. Several held payments and unknown amounts (review findings): every held payment of one order
//      keeps its own hold (never overwritten by a later payment, a repeated notification, a repeated
//      deposit or another job run), is decided on its own by payment id, and the order ends only
//      when nothing of it is still held. Refusing a payment whose arrived amount NOWPayments did not
//      report (missing, invalid, zero) records nothing and keeps it held with its evidence until the
//      owner enters a valid amount; a typed amount must agree with a valid reported one.
//
//   node scripts/nowpayments-smoke.js
const crypto = require('crypto');
const assert = require('node:assert/strict');

const API_KEY = 'np-smoke-key-' + crypto.randomBytes(8).toString('hex');
const IPN = 'np-smoke-ipn-' + crypto.randomBytes(8).toString('hex');
process.env.LEDGER_SECRET = process.env.LEDGER_SECRET || 'np-smoke-ledger-key-0123456789abcdef';
process.env.PF_QUIET_SECURITY_LOG = '1';
for (const k of ['NODE_ENV', 'NOWPAYMENTS_API_KEY', 'NOWPAYMENTS_IPN_SECRET', 'NOWPAYMENTS_PUBLIC', 'NOWPAYMENTS_OWNER_TEST', 'NOWPAYMENTS_API_BASE', 'NOWPAYMENTS_IPN_IPS', 'NOWPAYMENTS_BTC_ADDRESS', 'NOWPAYMENTS_USDT_ADDRESS', 'NOWPAYMENTS_SOL_ADDRESS', 'NOWPAYMENTS_USDC_SOL_ADDRESS', 'NOWPAYMENTS_USDT_SOL_ADDRESS', 'NOWPAYMENTS_SOLANA_ADDRESS', 'SOL_RPC_URL', 'SOL_RPC_URL_2', 'SOL_PRICE_SOURCES', 'SOL_PRICE_MAX_SPREAD_PCT', 'SOL_PRICE_TEST_BASE', 'PUBLIC_URL', 'ETH_RPC_URL', 'ETH_RPC_URL_2', 'BTC_API_URL', 'BTC_API_URL_2', 'TOKENBLOX_SANDBOX', 'TESTPAY_WEBHOOK_SECRET', 'RESERVE_USDT_ADDRESSES', 'RESERVE_BTC_ADDRESSES', 'PAYOUT_FROM_ADDRESS', 'PAYOUT_BTC_FROM_ADDRESSES']) delete process.env[k];

const store = require('../lib/store');
const np = require('../lib/nowpayments');
const payments = require('../lib/payments');
const journal = require('../lib/journal');
const finance = require('../lib/finance');
const economy = require('../lib/economy');
const help = require('./helpers/nowpayments-api');
const solHelp = require('./helpers/solana-rpc');
const sol = require('../lib/sol');
const solCheck = require('../lib/solCheck');

let checks = 0;
const ok = (c, m) => { assert.ok(c, m); checks++; };
const eq = (a, b, m) => { assert.deepEqual(a, b, m); checks++; };
const DAY = 86400000;
const person = (n, username, extra = {}) => ({ id: 'usr_00000000000000' + String(n).padStart(2, '0'), username, displayName: username, discordId: '96000000000000' + String(n).padStart(4, '0'), accountStanding: 'good', connections: { roblox: { connected: true, userId: String(82000 + n), username: username + 'RBX' } }, onboarding: { completedAt: new Date(Date.now() - 30 * DAY).toISOString() }, createdAt: new Date(Date.now() - 40 * DAY).toISOString(), ...extra });
const OWNER = person(1, 'Boss', { isAdmin: true, staffRole: 'owner' });
const ALPHA = person(11, 'Alpha');
const NP_BTC = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq';
const NP_USDT = '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359';
// One Solana wallet for SOL, USDC and USDT on Solana (the three Railway variables hold the same address).
const NP_SOL = solHelp.walletAddress();
const SOL_VARS = { NOWPAYMENTS_SOL_ADDRESS: NP_SOL, NOWPAYMENTS_USDC_SOL_ADDRESS: NP_SOL, NOWPAYMENTS_USDT_SOL_ADDRESS: NP_SOL };
const ALL = ['BTC', 'USDT', 'SOL', 'USDC_SOL', 'USDT_SOL'];
const on = () => Object.assign(process.env, { NOWPAYMENTS_API_KEY: API_KEY, NOWPAYMENTS_IPN_SECRET: IPN, NOWPAYMENTS_PUBLIC: '1', PUBLIC_URL: 'https://tokenblox.example', NOWPAYMENTS_BTC_ADDRESS: NP_BTC, NOWPAYMENTS_USDT_ADDRESS: NP_USDT, ...SOL_VARS });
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
    ok(/No payout wallet is set .*NOWPAYMENTS_BTC_ADDRESS.*NOWPAYMENTS_USDT_ADDRESS.*NOWPAYMENTS_SOL_ADDRESS.*NOWPAYMENTS_SOLANA_ADDRESS.*NOWPAYMENTS_USDC_SOL_ADDRESS.*NOWPAYMENTS_USDT_SOL_ADDRESS/.test(np.walletProblem()), 'missing payout wallets are named: ' + np.walletProblem());
    eq(np.availableCoins(), [], 'no wallet, no coin offered');
    process.env.NOWPAYMENTS_BTC_ADDRESS = 'bc1qnotanaddress';
    process.env.NOWPAYMENTS_USDT_ADDRESS = '0x5aaeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
    ok(/not a valid Bitcoin/.test(np.walletProblem()) && /not a valid Ethereum/.test(np.walletProblem()), 'a typo in either wallet is caught (the USDT one fails its checksum)');
    on();
    eq([np.walletProblem(), np.walletAddress('BTC'), np.walletAddress('USDT'), np.walletAddress('SOL'), np.walletAddress('USDC_SOL'), np.walletAddress('USDT_SOL')], ['', NP_BTC, NP_USDT.toLowerCase(), NP_SOL, NP_SOL, NP_SOL], 'valid wallets; the three Solana coins share one wallet');
    eq(np.availableCoins().map((k) => k.id), ALL, 'all five options are offered');
    // The Railway variable names, exactly: what each coin reads.
    eq(np.walletReport().map((r) => [r.id, r.variable]), [['BTC', 'NOWPAYMENTS_BTC_ADDRESS'], ['USDT', 'NOWPAYMENTS_USDT_ADDRESS'], ['SOL', 'NOWPAYMENTS_SOL_ADDRESS'], ['USDC_SOL', 'NOWPAYMENTS_USDC_SOL_ADDRESS'], ['USDT_SOL', 'NOWPAYMENTS_USDT_SOL_ADDRESS']], 'each coin reads its own variable');
    eq(np.COINS.map((k) => [k.id, k.code, k.network]), [['BTC', 'btc', 'Bitcoin network'], ['USDT', 'usdterc20', 'Ethereum network (ERC-20)'], ['SOL', 'sol', 'Solana network'], ['USDC_SOL', 'usdcsol', 'Solana network (SPL token)'], ['USDT_SOL', 'usdtsol', 'Solana network (SPL token)']], 'NOWPayments\' currency codes and the network each coin is paid on');
    eq([np.coin('USDC_SOL').mint, np.coin('USDT_SOL').mint, np.coin('SOL').mint], ['EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', null], 'the only USDC and USDT mints that count on Solana');
    for (const k of Object.keys(SOL_VARS)) delete process.env[k];
    process.env.NOWPAYMENTS_SOLANA_ADDRESS = NP_SOL;
    eq([np.walletAddress('SOL'), np.walletAddress('USDC_SOL'), np.walletAddress('USDT_SOL'), np.walletReport()[2].variable], [NP_SOL, NP_SOL, NP_SOL, 'NOWPAYMENTS_SOLANA_ADDRESS'], 'or one shared NOWPAYMENTS_SOLANA_ADDRESS for all three');
    const other = solHelp.walletAddress();
    process.env.NOWPAYMENTS_USDC_SOL_ADDRESS = other;
    ok(np.walletAddress('USDC_SOL') === other && np.walletAddress('SOL') === NP_SOL && /different payout addresses/.test(np.walletProblem()), 'a per-coin variable wins over the shared one, and different Solana addresses are pointed out');
    delete process.env.NOWPAYMENTS_SOLANA_ADDRESS; delete process.env.NOWPAYMENTS_USDC_SOL_ADDRESS;
    const ata = solHelp.offCurveAddress();
    for (const [bad, why] of [[ata, /program-derived/], [sol.MINTS.USDC_SOL, /token mint/], ['11111111111111111111111111111111', /program/], ['0OIl' + NP_SOL.slice(4), /not a Solana address/], [NP_USDT, /not a Solana address/]]) {
      process.env.NOWPAYMENTS_SOL_ADDRESS = bad;
      ok(!np.walletAddress('SOL') && why.test(np.walletProblem()) && /NOWPAYMENTS_SOL_ADDRESS is not a valid Solana wallet address/.test(np.walletProblem()), 'a bad Solana wallet is refused: ' + np.walletProblem());
    }
    ok(sol.signatureOk(help.solSignature()) && !sol.signatureOk('0x' + 'ab'.repeat(32)) && !sol.signatureOk('ab'.repeat(32)) && !sol.signatureOk(NP_SOL), 'a Solana transaction signature is base58 of 64 bytes (never a hex hash or an address)');
    delete process.env.NOWPAYMENTS_SOL_ADDRESS;
    eq(np.availableCoins().map((k) => k.id), ['BTC', 'USDT'], 'without the Solana wallet only Bitcoin and USDT ERC-20 are offered');
    {
      const db = world(), fa = require('../lib/financeAdmin'), real = fa.tokenSalesActive;
      fa.tokenSalesActive = () => true;
      try {
        ok(/not available right now/.test(payments.createOrder(db, U(db, ALPHA), { packageId: 'pkg_10', providerName: 'nowpayments', coin: 'SOL', termsVersion: 'test' }).error || ''), 'an order in a coin without its wallet is refused');
        const pop = String(require('../lib/v9html').tokenPopup(db, U(db, ALPHA)));
        ok(pop.includes('value="nowpayments:BTC"') && !pop.includes('value="nowpayments:SOL"') && !pop.includes('value="nowpayments:USDC_SOL"'), 'and not shown in the Buy pop-up');
        on();
        const pop5 = String(require('../lib/v9html').tokenPopup(db, U(db, ALPHA)));
        ok(ALL.every((id) => pop5.includes('value="nowpayments:' + id + '"')), 'with every wallet set, the pop-up offers all five');
        for (const k of np.COINS) ok(pop5.includes('<b>' + k.label + '</b><small data-network="' + k.network + '">' + k.network + '</small>'), 'the pop-up names ' + k.label + ' with its network (' + k.network + ')');
      } finally { fa.tokenSalesActive = real; }
    }
    on();
    // Helius only: SOL_RPC_URL; a second provider is never read.
    ok(!solCheck.configured() && /SOL_RPC_URL/.test(solCheck.setupProblem()), 'Solana proof is off without SOL_RPC_URL');
    process.env.SOL_RPC_URL_2 = 'https://solana.quicknode.example/key';
    ok(!solCheck.configured(), 'SOL_RPC_URL_2 alone does nothing (it is not read)');
    process.env.SOL_RPC_URL = 'https://mainnet.helius-rpc.com/?api-key=abc';
    ok(solCheck.configured() && solCheck.rpcUrl() === 'https://mainnet.helius-rpc.com/?api-key=abc' && np.proofReady('SOL') && np.proofReady('USDC_SOL') && np.proofReady('USDT_SOL'), 'SOL_RPC_URL (Helius) alone is enough for all three Solana coins');
    process.env.SOL_RPC_URL = 'http://mainnet.helius-rpc.com/?api-key=abc';
    ok(!solCheck.configured(), 'Helius over plain http is refused');
    delete process.env.SOL_RPC_URL; delete process.env.SOL_RPC_URL_2;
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
    // NOWPayments' invoice address /payment/?iid=… answers 301 to plain http, which the checkout
    // form's form-action refuses: the browser is sent to /payment?iid=…, which answers directly.
    eq(np.pageUrl('https://nowpayments.io/payment/?iid=4522625843'), 'https://nowpayments.io/payment?iid=4522625843', 'the browser is sent to NOWPayments\' page without the trailing slash (no plain-http redirect)');
    eq([np.pageUrl('https://nowpayments.io/payment?iid=1'), np.pageUrl('https://sandbox.nowpayments.io/payment/?iid=2'), np.pageUrl('https://evil.example/payment/?iid=3'), np.pageUrl('http://nowpayments.io/payment/?iid=4'), np.pageUrl('not a url')], ['https://nowpayments.io/payment?iid=1', 'https://sandbox.nowpayments.io/payment?iid=2', 'https://evil.example/payment/?iid=3', 'http://nowpayments.io/payment/?iid=4', 'not a url'], 'only NOWPayments\' https addresses are changed');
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
    ok(/without the buyer paying the fees .*false.*Nothing was charged/.test((await bad({ id: '123', invoice_url: 'https://nowpayments.io/payment/?iid=123', is_fee_paid_by_user: false })).error || ''), 'an invoice NOWPayments made without "fee paid by user" is refused');
    // NOWPayments' live answer usually leaves the field out (so does its own example): used, and
    // every payment is checked for fees on top instead.
    { const plain = await bad({ id: '123', invoice_url: 'https://nowpayments.io/payment/?iid=123' }); ok(!plain.error && plain.record?.feePaidByUser === true && plain.record.feeSettingEchoed === false, 'NOWPayments\' usual answer, which leaves is_fee_paid_by_user out, is used (each payment is still checked for fees on top)'); }
    for (const v of ['false', 0, 1, 'yes', {}]) ok(/without the buyer paying the fees/.test((await bad({ id: '123', invoice_url: 'https://nowpayments.io/payment/?iid=123', is_fee_paid_by_user: v })).error || ''), 'is_fee_paid_by_user ' + JSON.stringify(v) + ' is refused');
    ok((await bad({ id: '123', invoice_url: 'https://nowpayments.io/payment/?iid=123', is_fee_paid_by_user: 'True', is_fixed_rate: 'True' })).record?.feePaidByUser === true, 'NOWPayments\' "True" spelling counts as true');
    ok(/fixed rate/.test((await bad({ id: '123', invoice_url: 'https://nowpayments.io/payment/?iid=123', is_fee_paid_by_user: true, is_fixed_rate: false })).error || ''), 'an invoice without the fixed rate is refused');
    eq(api.invoices.get(good.record.invoiceId).is_fee_paid_by_user, true, 'and TokenBlox asks for it on every invoice');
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
    // Which price a payment is checked against: the estimate taken last before NOWPayments made it.
    const t0 = '2026-10-16T12:00:00.000Z', t1 = '2026-10-16T12:30:00.000Z';
    const moved = { totalCents: 1000, cryptoCoin: 'BTC', nowpayments: { estimate: { amount: '0.00016', at: t0 }, estimates: [{ amount: '0.00015', at: t1 }] } };
    const paidAt = (created) => np.feeOf(moved, { actually_paid: '0.0001527', pay_amount: '0.0001527', outcome_amount: '0.00015', outcome_currency: 'btc', created_at: created });
    eq([paidAt('2026-10-16T12:30:03.000Z').shortfallCents, paidAt('2026-10-16T12:30:03.000Z').priceSource], [0, 'checkout'], 'a payment made seconds after the buyer went to pay is checked against that estimate: the full price arrived');
    eq([paidAt('2026-10-16T12:10:00.000Z').shortfallCents, paidAt('2026-10-16T12:10:00.000Z').priceSource], [63, 'invoice'], 'one made before it is checked against the earlier estimate (63¢ short of it: held)');
    eq(np.priceReference(moved, {}).source, 'checkout', 'without a creation time, the newest estimate');
    eq(np.priceReference({ nowpayments: { estimate: { amount: '0.00016', at: t0 } } }, { created_at: '2026-10-16T11:00:00.000Z' }).source, 'invoice', 'a payment older than every estimate: the first one');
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
    ok(!np.proofReady('SOL') && !np.proofReady('USDC_SOL'), 'Solana proof needs SOL_RPC_URL (never the Ethereum or Bitcoin checks)');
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
  const SHORT = { BTC: '0.00000160', USDT: '0.100000', SOL: '0.000800000', USDC_SOL: '0.100000', USDT_SOL: '0.100000' };
  for (const id of ALL) {
    const db = world();
    db.settings.finance.packages = [{ id: 'pkg_10', priceCents: 1000, tokens: 1000, bonusTokens: 0, active: true }];
    const k = np.coin(id), code = k.code, q = help.quoteText(1000, code), coinName = k.label;
    const solRpc = solHelp.solanaRpc();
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
      if (u.host === '127.0.0.1:3') return solRpc.fetchImpl(url, opts);
      if (u.host === '127.0.0.1:1') {
        const p = u.pathname.slice(2);
        if (p === '/blocks/tip/height') return res(200, '900100');
        const m = p.match(/^\/tx\/([0-9a-f]{64})$/);
        return m && chain.get(m[1]) ? res(200, chain.get(m[1])) : res(404, 'Transaction not found');
      }
      return realFetch(url, opts);
    };
    Object.assign(process.env, { BTC_API_URL: 'http://127.0.0.1:1/a', BTC_API_URL_2: 'http://127.0.0.1:1/b', ETH_RPC_URL: 'http://127.0.0.1:2/', SOL_RPC_URL: solRpc.env.SOL_RPC_URL });
    // NOWPayments' payout reaches the wallet with exactly what it reported forwarding.
    const toWallet = (rec) => {
      if (k.chain === 'sol') solRpc.put(rec.payout_hash, solRpc.tx(rec.payout_hash, { to: NP_SOL, mint: k.mint, amount: np.units(String(rec.outcome_amount)) / 10n ** BigInt(18 - k.decimals) }));
      else if (id === 'BTC') chain.set(rec.payout_hash, { txid: rec.payout_hash, vin: [{ txid: 'aa'.repeat(32), vout: 0, prevout: { scriptpubkey_address: 'bc1qnowpaymentshot', value: 99999999 } }], vout: [{ scriptpubkey_address: NP_BTC, scriptpubkey_type: 'v0_p2wpkh', value: Number(np.units(String(rec.outcome_amount)) / 10n ** 10n) }], fee: 300, status: { confirmed: true, block_height: 900000, block_hash: 'bb'.repeat(32), block_time: Math.floor(Date.now() / 1000) } });
      else chain.set(rec.payout_hash.toLowerCase(), { receipt: { transactionHash: rec.payout_hash, status: '0x1', blockNumber: '0x' + (980).toString(16), logs: [{ address: usdtCheck.USDT_CONTRACT, topics: [usdtCheck.TRANSFER_TOPIC, usdtCheck.topicFor('0x' + '22'.repeat(20)), usdtCheck.topicFor(NP_USDT)], data: '0x' + (np.units(String(rec.outcome_amount)) / 10n ** 12n).toString(16).padStart(64, '0'), removed: false }] } });
    };
    const sync = (mins) => np.sync(() => db, () => {}, { fetchImpl: (url, o2) => (String(url).startsWith('http://127.0.0.1:') ? globalThis.fetch(url, o2) : api.fetchImpl(url, o2)), nowMs: Date.now() + mins * 60000 });
    try {
      ok(np.proofReady(id), coinName + ': the settlement check reads its chain');
      // The pop-up and the order page say who pays the fees before anything is sent.
      const pop = String(require('../lib/v9html').tokenPopup(db, U(db, ALPHA)));
      const o = await order(db, api, id);
      const page = String(require('../lib/paymenthtml').orderPage(db, U(db, ALPHA), o));
      ok(/plus every fee/.test(page) && page.includes(q.price.replace(/0+$/, '').replace(/\.$/, '')) && /service fee and the network fees\. NOWPayments shows the exact amount on its payment page before you send/.test(page) && !/1\.5%/.test(page) && /You get<\/dt><dd>10 Tokens/.test(page), coinName + ': before paying, the order page shows the price in the coin, that NOWPayments\' fee and the network fees come on top, and exactly 10 Tokens');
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
      // The same payment again (notification resent, the job run again): never a second credit.
      ipn(db, { ...rec, updated_at: new Date(Date.now() + 1000).toISOString() });
      np.paymentsOf(o2).forEach((x) => { delete x.done; });
      await sync(7);
      eq([finance.poolBalances(db, ALPHA.id).funded, db.finance.paymentEvents.filter((e) => e.eventId === 'nowpayments:' + rec.payment_id + ':paid').length, db.finance.paymentEvents.filter((e) => e.eventId.startsWith('nowpayments:' + rec.payment_id + ':settled')).length], [1000, 1, 1], coinName + ': a repeated notification and another job run credit and settle nothing more');
      ok(o2.settledAt && o2.nowpayments.proof?.state === 'verified', coinName + ': settled only after the $10 was proven on its chain: ' + o2.nowpayments.proof?.reason);
      eq([o2.nowpayments.fee.feeCents, o2.nowpayments.fee.buyerFee], [0, np.unitsText(np.units(q.total) - np.units(q.price))], coinName + ': TokenBlox\'s cost $0; the buyer\'s fees are recorded as the buyer\'s');
      eq([journal.balance(db, 'provider:nowpayments:settled'), journal.balance(db, 'provider:nowpayments:clearing'), journal.balance(db, 'expense:provider_fees')], [1000, 0, 0], coinName + ': TokenBlox received exactly $10; no fee is booked against it');
      const sold = journal.journal(db).filter((e) => e.refs?.orderId === o2.id);
      ok(sold.every((e) => !(e.lines || []).some((l) => /fee/.test(l.account))), coinName + ': no fee line anywhere in this sale\'s entries');
      const view = String(require('../lib/paymenthtml').orderPage(db, U(db, ALPHA), o2));
      ok(view.includes(String(rec.pay_amount)) && /price plus fees/.test(view) && /: NOWPayments&#39;? ?service fee|NOWPayments' service fee and the network fees/.test(view), coinName + ': after paying, the order page shows the total sent and the fees in it');
      // NOWPayments forwards less than the price. Strict hold (owner decision): nothing is credited
      // until the owner decides; the buyer only sees that the payment is being reviewed.
      const tokensNow = () => finance.poolBalances(db, ALPHA.id).funded + finance.poolBalances(db, ALPHA.id).funded_pending;
      const o3 = await order(db, api, id);
      const shortRec = api.pay(o3, { shortfall: SHORT[id] });
      ipn(db, shortRec);
      toWallet(shortRec);
      await sync(9);
      eq([o3.status, tokensNow(), np.holdFor(o3)?.status, np.holdFor(o3)?.fee?.shortfallCents], ['created', 1000, 'open', 10], coinName + ': 10¢ of the price did not arrive: held, no Tokens added (only the earlier order\'s 10)');
      ok((db.finance.riskFlags || []).some((x) => x.type === 'nowpayments_shortfall_hold' && x.detail.includes(o3.id)), coinName + ': the owner is told');
      ok((db.notifications || []).some((x) => x.userId === ALPHA.id && /being reviewed\. Contact Support if you need assistance/.test(x.body || x.text || x.message || JSON.stringify(x))), coinName + ': the buyer is told only that the payment is being reviewed');
      await sync(10); await sync(11);
      eq([o3.status, tokensNow()], ['created', 1000], coinName + ': more runs never credit it, nor end the order');
      await np.sync(() => db, () => {}, { fetchImpl: (url, o2) => (String(url).startsWith('http://127.0.0.1:') ? globalThis.fetch(url, o2) : api.fetchImpl(url, o2)), nowMs: Date.now() + 2 * DAY });
      eq(o3.status, 'created', coinName + ': a held order does not expire after a day');
      ok(/Only the owner/.test(np.decideHeld(db, U(db, ALPHA), o3.id, 'credit', 'I want my Tokens now').error || ''), coinName + ': only the owner decides');
      ok(/10 characters/.test(np.decideHeld(db, U(db, OWNER), o3.id, 'credit', 'ok').error || ''), coinName + ': with a reason');
      ok(np.decideHeld(db, U(db, OWNER), o3.id, 'credit', 'NOWPayments confirmed the network fee rose').requested, coinName + ': the owner requests the credit');
      eq([o3.status, tokensNow()], ['created', 1000], coinName + ': nothing is credited from the saved answer');
      ok(/already requested/.test(np.decideHeld(db, U(db, OWNER), o3.id, 'credit', 'NOWPayments confirmed the network fee rose').error || ''), coinName + ': requested once');
      await sync(12);
      ok(/No payment of this order/.test(np.decideHeld(db, U(db, OWNER), o3.id, 'refuse', 'changed my mind about it').error || ''), coinName + ': decided once');
      eq([o3.status, tokensNow(), o3.nowpayments.fee.shortfallCents], ['cleared', 2000, 10], coinName + ': then exactly 10 Tokens, and the 10¢ is TokenBlox\'s cost');
      eq([journal.balance(db, 'provider:nowpayments:settled'), journal.balance(db, 'expense:provider_fees')], [1990, 10], coinName + ': settled money is what really arrived ($9.90); the 10¢ is a visible provider fee, never hidden');
      ok(db.auditLog.some((x) => x.action === 'finance_nowpayments_held_credited' && x.targetId === o3.id), coinName + ': audited');
      // Or the owner refuses it: no Tokens, what arrived is owed back, the order ends.
      const o4 = await order(db, api, id);
      const shortRec4 = api.pay(o4, { shortfall: SHORT[id] });
      ipn(db, shortRec4); toWallet(shortRec4);
      await sync(13);
      ok(np.decideHeld(db, U(db, OWNER), o4.id, 'refuse', 'Not covered by the buyer: returning it').ok, coinName + ': the owner refuses one');
      eq([o4.status, tokensNow(), np.owedOf(o4).map((x) => [x.kind, x.status, np.units(x.amount) === np.units(String(shortRec4.actually_paid))])], ['failed', 2000, [['shortfall', 'open', true]]], coinName + ': refused: no Tokens, the full amount paid is owed back, the order failed');
      const page4 = String(require('../lib/paymenthtml').orderPage(db, U(db, ALPHA), o4));
      ok(!/shortfall|forwarded|NOWPayments forwarded|provider fee/i.test(page4), coinName + ': the buyer\'s page never mentions the internal shortfall');
      // The coin's price moves between opening the order page and paying (BTC and SOL). NOWPayments
      // freezes its rate when the payment is made: the estimate taken as the buyer goes to its page
      // is the price checked, so the full price at the frozen rate is credited without a hold.
      if (['BTC', 'SOL'].includes(id)) {
        const before = tokensNow();
        const o5 = await order(db, api, id);
        api.rate[code] = code === 'btc' ? 15n : 79200n; // the coin rose: fewer units per dollar
        np.addEstimate(o5, await np.checkoutEstimate(o5, { fetchImpl: api.fetchImpl }));
        const rec5 = api.pay(o5, {});
        ok(np.units(String(rec5.outcome_amount)) < np.units(o5.nowpayments.estimate.amount), coinName + ': less ' + code + ' arrives than the estimate when the order page opened (the price rose)');
        ipn(db, rec5); toWallet(rec5);
        await sync(14);
        eq([o5.status, tokensNow() - before, np.holdFor(o5), o5.nowpayments.fee.shortfallCents, o5.nowpayments.fee.priceSource], ['cleared', 1000, null, 0, 'checkout'], coinName + ': checked against the price when the buyer went to pay: credited, no hold, no cost');
        // A real shortfall at that same price is still held (strict, no tolerance).
        const o6 = await order(db, api, id);
        np.addEstimate(o6, await np.checkoutEstimate(o6, { fetchImpl: api.fetchImpl }));
        const rec6 = api.pay(o6, { shortfall: code === 'btc' ? '0.00000001' : '0.000000001' });
        ipn(db, rec6); toWallet(rec6);
        await sync(15);
        eq([o6.status, np.holdFor(o6)?.why], ['created', 'shortfall'], coinName + ': one unit short of the price at the frozen rate: held');
        // A payment made long after the last estimate (an old link) is compared with that estimate:
        // a price move then still holds it for the owner (strict).
        const o7 = await order(db, api, id);
        api.rate[code] = code === 'btc' ? 14n : 78400n;
        const rec7 = api.pay(o7, {});
        ipn(db, rec7); toWallet(rec7);
        await sync(16);
        eq([o7.status, np.holdFor(o7)?.why], ['created', 'shortfall'], coinName + ': no estimate near the payment: the strict rule holds it');
        delete api.rate[code];
      }
      eq(journal.verify(db), [], coinName + ': the books balance');
      eq(economy.backingIssues(db), [], coinName + ': every Token is backed');
    } finally {
      globalThis.fetch = realFetch;
      for (const v of ['BTC_API_URL', 'BTC_API_URL_2', 'ETH_RPC_URL', 'SOL_RPC_URL']) delete process.env[v];
    }
  }

  // ---------------- 13. Solana proof on Helius alone (lib/solCheck.js) ----------------
  {
    const rpc = solHelp.solanaRpc({ base: 'http://127.0.0.1:4' });
    process.env.SOL_RPC_URL = rpc.env.SOL_RPC_URL;
    const notBeforeMs = Date.now() - 60000;
    const USDC = sol.MINTS.USDC_SOL, USDT = sol.MINTS.USDT_SOL;
    const prove = (sig, id, f = rpc.fetchImpl) => { const k = np.coin(id); return solCheck.prove(sig, { address: NP_SOL, mint: k.mint, decimals: k.decimals, unit: k.unit, notBeforeMs, fetchImpl: f }); };
    const put = (t) => { const sig = help.solSignature(); rpc.put(sig, rpc.tx(sig, t)); return sig; };
    const rejects = async (fn, re, m) => { let e = null; try { await fn(); } catch (err) { e = err; } ok(e && re.test(e.message), m + ': ' + (e && e.message)); };
    let r = await prove(put({ to: NP_SOL, amount: 80000000 }), 'SOL');
    eq([r.state, r.units], ['verified', np.units('0.08')], 'SOL: 0.08 SOL into the wallet, finalized: ' + r.reason);
    const usdcSig = put({ to: NP_SOL, mint: USDC, amount: 10000000 });
    r = await prove(usdcSig, 'USDC_SOL');
    eq([r.state, r.units], ['verified', np.units('10')], 'USDC on Solana: 10 USDC of the real mint to the wallet');
    r = await prove(put({ to: NP_SOL, mint: USDT, amount: 10000000 }), 'USDT_SOL');
    eq([r.state, r.units], ['verified', np.units('10')], 'USDT on Solana: 10 USDT of the real mint to the wallet');
    ok(['getGenesisHash', 'getTransaction', 'getSignatureStatuses'].every((m) => rpc.state.calls.includes(m)), 'Helius is asked for mainnet, the transaction and its finality');
    r = await prove(usdcSig, 'USDT_SOL');
    ok(r.state === 'rejected' && /pays nothing in USDT \(mint Es9v/.test(r.reason), 'USDC sent where USDT was ordered: refused');
    r = await prove(usdcSig, 'SOL');
    eq(r.state, 'rejected', 'a token transfer is never SOL');
    r = await prove(put({ to: NP_SOL, mint: solHelp.walletAddress(), amount: 10000000 }), 'USDC_SOL');
    ok(r.state === 'rejected' && /pays nothing/.test(r.reason), 'a look-alike "USDC" (another mint): refused');
    r = await prove(put({ to: NP_SOL, mint: USDC, amount: 10000000, programId: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb' }), 'USDC_SOL');
    eq(r.state, 'rejected', 'the right mint under another token program: refused');
    r = await prove(put({ to: NP_SOL, owner: solHelp.walletAddress(), mint: USDC, amount: 10000000 }), 'USDC_SOL');
    eq(r.state, 'rejected', 'a token account owned by someone else: refused');
    r = await prove(put({ to: solHelp.walletAddress(), amount: 80000000 }), 'SOL');
    eq(r.state, 'rejected', 'SOL to another wallet: refused');
    r = await prove(put({ to: NP_SOL, amount: 80000000, err: { InstructionError: [0, 'Custom'] } }), 'SOL');
    ok(r.state === 'rejected' && /failed/.test(r.reason), 'a failed transaction: refused');
    r = await prove(put({ to: NP_SOL, amount: 80000000, blockTime: Math.floor((notBeforeMs - 3 * 3600000) / 1000) }), 'SOL');
    ok(r.state === 'rejected' && /older than the order/.test(r.reason), 'a transaction older than the order: refused');
    r = await prove(help.solSignature(), 'SOL');
    eq(r.state, 'pending', 'not finalized yet (Helius does not have it at finalized): waits');
    let sig = put({ to: NP_SOL, amount: 80000000 });
    rpc.statuses.set(sig, { slot: 300000000, err: null, confirmationStatus: 'confirmed' });
    eq((await prove(sig, 'SOL')).state, 'pending', 'its status is only "confirmed": waits');
    rpc.statuses.set(sig, null);
    eq((await prove(sig, 'SOL')).state, 'pending', 'no status: waits');
    rpc.statuses.set(sig, { slot: 299999999, err: null, confirmationStatus: 'finalized' });
    eq((await prove(sig, 'SOL')).state, 'error', 'Helius\'s two answers disagree on the slot: not settled');
    rpc.statuses.set(sig, { slot: 300000000, err: { InstructionError: [0, 'x'] }, confirmationStatus: 'finalized' });
    eq((await prove(sig, 'SOL')).state, 'rejected', 'its status shows an error: refused');
    for (const bad of ['0x' + 'ab'.repeat(32), 'ab'.repeat(32), NP_SOL, '']) eq((await prove(bad, 'SOL')).state, 'rejected', 'not a Solana signature (' + (bad.slice(0, 10) || 'empty') + '): refused');
    rpc.state.down = true;
    await rejects(() => prove(usdcSig, 'USDC_SOL'), /Helius answered HTTP 503/, 'Helius down: no answer, never a success');
    rpc.state.down = false;
    await rejects(() => prove(usdcSig, 'USDC_SOL', async () => { const e = new Error('aborted'); e.name = 'AbortError'; throw e; }), /did not answer within 10 seconds/, 'Helius slow: no answer');
    await rejects(() => prove(usdcSig, 'USDC_SOL', async () => { throw new Error('connect ECONNREFUSED ' + rpc.env.SOL_RPC_URL); }), /\[rpc\]/, 'the Helius address (with its API key) never appears in an error');
    const dev = solHelp.solanaRpc({ base: 'http://127.0.0.1:5' });
    dev.state.genesis = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG';
    process.env.SOL_RPC_URL = dev.env.SOL_RPC_URL;
    const devSig = help.solSignature(); dev.put(devSig, dev.tx(devSig, { to: NP_SOL, amount: 80000000 }));
    await rejects(() => prove(devSig, 'SOL', dev.fetchImpl), /not a Solana mainnet endpoint/, 'a devnet endpoint (free test SOL) is refused');
    process.env.SOL_RPC_URL = rpc.env.SOL_RPC_URL;
    ok(!np.sameHash(np.coin('SOL'), devSig, devSig.toLowerCase()) && np.sameHash(np.coin('BTC'), 'AB'.repeat(32), 'ab'.repeat(32)), 'Solana signatures are compared exactly (case matters); hex hashes are not');

    // Review finding: money that only moves between the wallet's own accounts is not income. A raw
    // transaction as Helius shows it: the wallet (fee payer), its token accounts A and B, and C.
    {
      const tb = (i, owner, amount, mint = USDC) => ({ accountIndex: i, mint, owner, programId: sol.TOKEN_PROGRAM, uiTokenAmount: { amount: String(amount), decimals: 6 } });
      const raw = (sig, { keys, pre, post, preTok, postTok }) => ({ slot: 300000000, blockTime: Math.floor(Date.now() / 1000), meta: { err: null, fee: 5000, preBalances: pre, postBalances: post, preTokenBalances: preTok, postTokenBalances: postTok }, transaction: { signatures: [sig], message: { accountKeys: keys.map((k, i) => ({ pubkey: k, signer: i === 0, writable: true })) } }, version: 0 });
      const A = solHelp.offCurveAddress(), B = solHelp.offCurveAddress(), C = solHelp.offCurveAddress(), other = solHelp.walletAddress(), RENT = 2039280;
      // 10 USDC from A to B (both the wallet's), then A is closed: A is in preTokenBalances only, and
      // its rent goes back to the wallet.
      const moveSig = help.solSignature();
      const move = raw(moveSig, { keys: [NP_SOL, A, B], pre: [1000000000, RENT, RENT], post: [1000000000 + RENT - 5000, 0, RENT], preTok: [tb(1, NP_SOL, 10000000), tb(2, NP_SOL, 0)], postTok: [tb(2, NP_SOL, 10000000)] });
      rpc.put(moveSig, move);
      eq([solCheck.received(move, NP_SOL, USDC), solCheck.received(move, NP_SOL, null)], [0n, -5000n], 'A to B inside the wallet with A closed: no USDC received (net 0), and the returned rent is not SOL received (net minus the fee)');
      r = await prove(moveSig, 'USDC_SOL');
      ok(r.state === 'rejected' && /pays nothing in USDC/.test(r.reason), 'so it never proves a USDC payout');
      eq((await prove(moveSig, 'SOL')).state, 'rejected', 'nor a SOL payout');
      // The same move plus 7 USDC really arriving from someone else's account C.
      const mixSig = help.solSignature();
      const mix = raw(mixSig, { keys: [NP_SOL, A, B, C, other], pre: [1000000000, RENT, RENT, RENT, 50000000], post: [1000000000 + RENT - 5000, 0, RENT, RENT, 50000000], preTok: [tb(1, NP_SOL, 10000000), tb(2, NP_SOL, 0), tb(3, other, 100000000)], postTok: [tb(2, NP_SOL, 17000000), tb(3, other, 93000000)] });
      rpc.put(mixSig, mix);
      r = await prove(mixSig, 'USDC_SOL');
      eq([r.state, r.units], ['verified', np.units('7')], 'with 7 USDC arriving from outside as well, exactly the 7 count (not the 17 now in B)');
      // An account that leaves the wallet (its owner changes) is money going out.
      const away = raw(help.solSignature(), { keys: [NP_SOL, A], pre: [1000000000, RENT], post: [1000000000 - 5000, RENT], preTok: [tb(1, NP_SOL, 10000000)], postTok: [tb(1, other, 10000000)] });
      eq(solCheck.received(away, NP_SOL, USDC), -10000000n, 'a token account handed to another owner counts as going out');
      // Other tokens of the wallet (USDT moving) never change the USDC figure.
      const usdtMove = raw(help.solSignature(), { keys: [NP_SOL, A, B], pre: [1000000000, RENT, RENT], post: [1000000000 - 5000, RENT, RENT], preTok: [tb(1, NP_SOL, 0, USDT)], postTok: [tb(1, NP_SOL, 9000000, USDT)] });
      eq([solCheck.received(usdtMove, NP_SOL, USDC), solCheck.received(usdtMove, NP_SOL, USDT)], [0n, 9000000n], 'each mint is counted on its own');
      const broken = raw(help.solSignature(), { keys: [NP_SOL, A], pre: [1, 1], post: [1, 1], preTok: [{ ...tb(1, NP_SOL, 1), uiTokenAmount: {} }], postTok: [] });
      eq(solCheck.received(broken, NP_SOL, USDC), null, 'an unreadable closed-account balance makes the answer incomplete (never a guess)');
    }

    // Through the job: a payout in the wrong token is set aside; Helius down leaves it unsettled.
    const db = world();
    const sync = (mins) => np.sync(() => db, () => {}, { fetchImpl: (url, o2) => (String(url).startsWith('http://127.0.0.1:4') ? rpc.fetchImpl(url, o2) : api.fetchImpl(url, o2)), nowMs: Date.now() + mins * 60000 });
    const o = await order(db, api, 'USDC_SOL');
    eq([o.cryptoCoin, o.nowpayments.payCurrency, api.invoices.get(o.nowpayments.invoiceId).pay_currency], ['USDC_SOL', 'usdcsol', 'usdcsol'], 'the invoice asks for USDC on Solana (usdcsol)');
    const rec = api.pay(o, {});
    ipn(db, rec);
    rpc.put(rec.payout_hash, rpc.tx(rec.payout_hash, { to: NP_SOL, mint: USDT, amount: 10000000 }));
    await sync(3);
    ok(o.status === 'captured' && !o.settledAt && /pays nothing in USDC/.test(o.nowpayments.settleBlocked?.reason || ''), 'credited from NOWPayments\' answer, but the payout moved USDT, not USDC: set aside, not settled');
    ok(/Enter the Solana transaction signature/.test(np.confirmReceived(db, U(db, OWNER), o.id, '0x' + 'ab'.repeat(32), 'Checked the Solana wallet on Solscan').error || ''), 'the owner\'s confirmation needs a Solana signature, not a hex hash');
    const mine = help.solSignature();
    ok(np.confirmReceived(db, U(db, OWNER), o.id, mine, 'Checked the Solana wallet on Solscan').ok && o.nowpayments.receivedConfirmed.txid === mine, 'a Solana signature is kept exactly as typed (case matters)');
    const o2 = await order(db, api, 'SOL');
    const rec2 = api.pay(o2, {});
    ipn(db, rec2);
    rpc.put(rec2.payout_hash, rpc.tx(rec2.payout_hash, { to: NP_SOL, amount: Number(np.units(String(rec2.outcome_amount)) / 10n ** 9n) }));
    rpc.state.down = true;
    await sync(6);
    ok(o2.status === 'captured' && !o2.settledAt && o2.nowpayments.proof?.state === 'error' && !o2.nowpayments.settleBlocked, 'Helius down: the payment stays unsettled (nothing assumed), and is checked again later: ' + o2.nowpayments.proof?.reason);
    eq([Boolean(o.settledAt), journal.balance(db, 'provider:nowpayments:settled')], [true, 1299], 'only the payment the owner confirmed settled while Helius was down');
    rpc.state.down = false;
    await sync(9);
    ok(o2.settledAt && o2.nowpayments.proof.state === 'verified', 'once Helius answers, it settles');
    // Paid on the wrong network: USDT on Ethereum for a USDT-on-Solana order.
    const o3 = await order(db, api, 'USDT_SOL');
    const wrong = api.pay(o3, { coinCode: 'usdterc20' });
    ipn(db, wrong);
    await sync(12);
    ok(o3.status === 'created' && /Paid in usdterc20, not usdtsol/.test(np.paymentsOf(o3)[0].review || ''), 'USDT sent on Ethereum for a Solana order: never credited');
    eq(np.owedOf(o3).map((x) => [x.coin, x.kind]), [['USDT', 'review']], 'it is owed back in the coin really paid (USDT on Ethereum)');
    const rec4 = api.pay(o3, { coinCode: 'usdcsol' });
    ipn(db, rec4);
    await sync(15);
    ok(o3.status === 'created' && /Paid in usdcsol, not usdtsol/.test(np.paymentsOf(o3)[1].review || ''), 'USDC for a USDT order (same network, another coin): never credited');
    eq(journal.verify(db), [], 'the books balance');
    delete process.env.SOL_RPC_URL;
  }

  // ---------------- 14. holdings: the Solana wallet ----------------
  {
    const holdings = require('../lib/holdings');
    const rpc = solHelp.solanaRpc({ base: 'http://127.0.0.1:6' });
    Object.assign(process.env, rpc.env);
    eq(holdings.sources(), ['sol_wallets'], 'the Solana wallet is read once SOL_RPC_URL (Helius) is set');
    rpc.wallets.set(NP_SOL, { lamports: 2000000000, tokens: { [sol.MINTS.USDC_SOL]: 30000000, [sol.MINTS.USDT_SOL]: 20500000 } });
    const db = world();
    const o = await order(db, api, 'USDC_SOL');
    o.nowpayments.owedBack = [{ id: 'owe_test', paymentId: '1', coin: 'USDC_SOL', amount: '5', kind: 'overpaid', status: 'open', recordedAt: new Date().toISOString() }];
    let h = await holdings.check(() => db, () => {}, { fetchImpl: rpc.fetchImpl, nowMs: Date.now() });
    const s1 = h.sources.find((x) => x.key === 'sol_wallets');
    eq([s1.ok, s1.cents], [true, 25000 + 3000 + 2050 - 500], '2 SOL at $125 (the lower price) + 30 USDC + 20.50 USDT, less 5 USDC owed back: ' + s1.detail);
    rpc.prices.kraken = '140.00';
    h = await holdings.check(() => db, () => {}, { fetchImpl: rpc.fetchImpl, nowMs: Date.now() + 11 * 60000 });
    ok(!h.sources[0].ok && /disagree/.test(h.sources[0].error || ''), 'SOL price sources that disagree: not read (never counted)');
    rpc.prices.kraken = '125.40'; rpc.state.down = true;
    h = await holdings.check(() => db, () => {}, { fetchImpl: rpc.fetchImpl, nowMs: Date.now() + 22 * 60000 });
    ok(!h.sources[0].ok && !String(h.sources[0].error).includes('api-key'), 'Helius down: not read, and its address is never shown: ' + h.sources[0].error);
    for (const v of Object.keys(rpc.env)) delete process.env[v];
  }

  // ---------------- 15. partly paid, then finished ----------------
  {
    const db = world();
    const later = ((t) => () => (t += 3 * 60000))(Date.now());
    const run = () => np.sync(() => db, () => {}, { fetchImpl: api.fetchImpl, nowMs: later() });
    const q = help.quoteText(1299, 'usdterc20');
    const tokens = () => { const b = finance.poolBalances(db, ALPHA.id); return b.funded + b.funded_pending; };
    const open = (o) => np.owedOf(o).filter((x) => x.status === 'open');
    // Partly paid: owed back at once, and still watched.
    const o = await order(db, api, 'USDT');
    const rec = api.pay(o, { status: 'partially_paid', paid: '5' });
    ipn(db, rec);
    await run();
    const p = np.paymentsOf(o)[0];
    eq([o.status, open(o).map((x) => [x.kind, x.amount]), Boolean(p.done)], ['created', [['partial', '5']], false], 'partly paid: no Tokens, 5 USDT owed back, and the payment is still watched');
    // More arrives, still short: the same entry follows it (never a second one).
    Object.assign(rec, { actually_paid: 9, updated_at: new Date(Date.now() + 1000).toISOString() });
    ipn(db, rec);
    await run();
    eq([o.status, np.owedOf(o).map((x) => [x.kind, x.amount, x.status])], ['created', [['partial', '9', 'open']]], 'more arrives: one open entry, now 9 USDT');
    eq(np.owedCoin(db, 'USDT'), np.units('9'), 'owed back counts 9 USDT once');
    // NOWPayments moves it to finished (the rest arrived).
    Object.assign(rec, { payment_status: 'finished', actually_paid: Number(q.total), outcome_amount: Number(q.price), payout_hash: '0x' + crypto.randomBytes(32).toString('hex'), updated_at: new Date(Date.now() + 2000).toISOString() });
    ipn(db, rec);
    await run();
    eq([o.status, tokens(), o.nowpayments.creditedPaymentId], ['captured', 1000, String(rec.payment_id)], 'finished: exactly the order\'s 10 Tokens');
    eq(np.owedOf(o).map((x) => [x.kind, x.status]), [['partial', 'applied']], 'the amount owed back is closed as used for the order, not left owed');
    ok(np.owedOf(o)[0].applied?.reason && db.auditLog.some((a) => a.action === 'finance_nowpayments_owed_applied' && a.targetId === o.id), 'with its reason, audited');
    eq([np.owedCoin(db, 'USDT'), np.view(db).owedOpen.length], [0n, 0], 'nothing is owed back any more, so the reserve reading takes nothing out for it');
    const page = String(require('../lib/paymenthtml').orderPage(db, U(db, ALPHA), o));
    ok(!/owed back to you/.test(page), 'the player is no longer told money is owed back');
    ok(/Not owed: the payment completed and was credited/.test(String(require('../lib/financehtml').financePage(db, U(db, OWNER), { mfaAt: new Date().toISOString() }, ''))), 'Admin → Finance shows it as not owed');
    ok(/already applied/.test(np.recordOwedReturned(db, U(db, OWNER), o.id, np.owedOf(o)[0].id, '0x' + 'ab'.repeat(32), 'Sent it back by hand from the wallet').error || ''), 'and it cannot be recorded as returned');
    await run(); await run();
    eq([tokens(), db.finance.paymentEvents.filter((e) => e.eventId === 'nowpayments:' + rec.payment_id + ':paid').length, np.owedOf(o).length], [1000, 1, 1], 'more runs change nothing');
    // Partly paid, then finished but still short: one open entry with what arrived, no Tokens.
    const o2 = await order(db, api, 'USDT');
    const rec2 = api.pay(o2, { status: 'partially_paid', paid: '6' });
    ipn(db, rec2); await run();
    Object.assign(rec2, { payment_status: 'finished', actually_paid: 12, outcome_amount: 10, updated_at: new Date(Date.now() + 1000).toISOString() });
    ipn(db, rec2); await run();
    eq([o2.status, np.owedOf(o2).filter((x) => x.status === 'open').map((x) => [x.kind, x.amount])], ['created', [['partial', '12']]], 'finished but short: not credited, one open entry of 12 USDT');
    // Partly paid, then expired: what arrived stays owed once.
    const o3 = await order(db, api, 'USDT');
    const rec3 = api.pay(o3, { status: 'partially_paid', paid: '4' });
    ipn(db, rec3); await run();
    Object.assign(rec3, { payment_status: 'expired', updated_at: new Date(Date.now() + 1000).toISOString() });
    ipn(db, rec3); await run();
    eq([o3.status === 'captured', np.owedOf(o3).map((x) => [x.kind, x.amount, x.status]), Boolean(np.paymentsOf(o3)[0].done)], [false, [['partial', '4', 'open']], true], 'expired after a part: 4 USDT owed back once; the payment is finished with');
    // Partly paid, the owner returned it, then NOWPayments says finished: never credited.
    const o4 = await order(db, api, 'USDT');
    const rec4 = api.pay(o4, { status: 'partially_paid', paid: '5' });
    ipn(db, rec4); await run();
    ok(np.recordOwedReturned(db, U(db, OWNER), o4.id, np.owedOf(o4)[0].id, '0x' + 'cd'.repeat(32), 'Returned the 5 USDT to the payer by hand').ok, 'the owner returns the part by hand');
    Object.assign(rec4, { payment_status: 'finished', actually_paid: Number(q.total), outcome_amount: Number(q.price), payout_hash: '0x' + crypto.randomBytes(32).toString('hex'), updated_at: new Date(Date.now() + 1000).toISOString() });
    ipn(db, rec4); await run();
    ok(o4.status === 'created' && /already returned/.test(np.paymentsOf(o4)[0].review || ''), 'then finished: not credited (that money went back), the owner is told');
    eq(tokens(), 1000, 'Tokens: only the one completed order');
    eq(journal.verify(db), [], 'the books balance');
  }

  // ---------------- 16. strict hold when the fees or figures cannot be verified ----------------
  {
    const db = world();
    const later = ((t) => () => (t += 3 * 60000))(Date.now());
    const run = (fetchImpl = api.fetchImpl) => np.sync(() => db, () => {}, { fetchImpl, nowMs: later() });
    const tokens = () => { const b = finance.poolBalances(db, ALPHA.id); return b.funded + b.funded_pending; };
    const held = (o) => np.holdFor(o) || undefined;
    const o = await order(db, api, 'USDT');
    ipn(db, api.pay(o, {}));
    await run();
    eq([o.status, o.nowpayments.feeOnTop, held(o)], ['captured', true, undefined], 'fees on top and the full price: credited, nothing held');
    const q = help.quoteText(1299, 'usdterc20');
    // The amount asked is only the price: the fees were not added on top.
    const o2 = await order(db, api, 'USDT');
    const rec2 = api.pay(o2, {});
    Object.assign(rec2, { pay_amount: Number(q.price), actually_paid: Number(q.price), outcome_amount: Number(q.price) });
    ipn(db, rec2); await run();
    eq([o2.status, held(o2)?.why, held(o2)?.status], ['created', 'fees', 'open'], 'fees not added on top: held, no Tokens');
    // NOWPayments says the buyer did not pay the fees.
    const o3 = await order(db, api, 'USDT');
    const rec3 = api.pay(o3, {});
    rec3.is_fee_paid_by_user = false;
    ipn(db, rec3); await run();
    eq([o3.status, held(o3)?.why], ['created', 'fees'], 'NOWPayments reports the fees were not paid by the buyer: held');
    // The forwarded amount is missing: the figures cannot be verified.
    const o4 = await order(db, api, 'USDT');
    const rec4 = api.pay(o4, {});
    delete rec4.outcome_amount;
    ipn(db, rec4); await run();
    eq([o4.status, held(o4)?.why], ['created', 'unverified'], 'no forwarded amount: held as unverifiable');
    // No price in the coin was recorded (NOWPayments' estimate failed): cannot be verified either.
    const fa = require('../lib/financeAdmin'), realActive = fa.tokenSalesActive;
    fa.tokenSalesActive = () => true;
    let o5;
    try {
      o5 = payments.createOrder(db, U(db, ALPHA), { packageId: 'pkg_10', providerName: 'nowpayments', coin: 'BTC', termsVersion: 'test' }).order;
      const inv = await np.createInvoice(o5, U(db, ALPHA), { fetchImpl: async (url, o2b) => (String(url).includes('/estimate') ? { status: 500, text: async () => '{}' } : api.fetchImpl(url, o2b)) });
      o5.nowpayments = inv.record;
    } finally { fa.tokenSalesActive = realActive; }
    ipn(db, api.pay(o5, {})); await run();
    eq([o5.status, held(o5)?.why], ['created', 'unverified'], 'no recorded price in the coin: held as unverifiable');
    eq(tokens(), 1000, 'only the verified payment added Tokens');
    ok([o2, o3, o4, o5].every((x) => held(x).api.payment_id && held(x).fee), 'each hold keeps NOWPayments\' answer and the figures (refund and reconciliation records)');
    ok((db.finance.riskFlags || []).filter((f) => f.type === 'nowpayments_payment_held').length >= 4, 'the owner is told about each');
    const page = String(require('../lib/paymenthtml').orderPage(db, U(db, ALPHA), o4));
    ok(/Your payment is being reviewed/.test(page) && !/unverif|figures|outcome/i.test(page), 'the buyer only sees that it is being reviewed');

    // The owner's credit is checked again with NOWPayments before anything is added.
    const request = (x) => np.decideHeld(db, U(db, OWNER), x.id, 'credit', 'Checked it with NOWPayments support');
    // Changed since it was held.
    ok(request(o2).requested, 'credit requested');
    rec2.actually_paid = Number(q.price) - 1;
    await run();
    ok(o2.status === 'created' && held(o2).approval.status === 'refused' && /changed since it was held \(actually_paid\)/.test(held(o2).approval.result), 'NOWPayments now reports another amount: not credited (' + held(o2).approval.result + ')');
    ok((db.finance.riskFlags || []).some((f) => f.type === 'nowpayments_held_recheck_refused' && f.detail.includes(o2.id)), 'the owner is told');
    // Refunded since.
    ok(request(o3).requested, 'credit requested again elsewhere');
    rec3.payment_status = 'refunded';
    await run();
    ok(o3.status === 'created' && held(o3).approval.status === 'refused' && /refunded/.test(held(o3).approval.result), 'refunded since: not credited');
    // NOWPayments no longer knows the payment.
    ok(request(o4).requested, 'credit requested');
    api.pays.delete(String(rec4.payment_id));
    await run();
    ok(o4.status === 'created' && /no longer knows this payment/.test(held(o4).approval.result || ''), 'unknown to NOWPayments: not credited');
    // NOWPayments does not answer: the request waits; nothing is credited.
    ok(request(o5).requested, 'credit requested');
    await run(async (url, o2b) => { if (String(url).includes('/payment/')) throw new Error('network down'); return api.fetchImpl(url, o2b); });
    eq([o5.status, held(o5).approval.status], ['created', 'requested'], 'no answer from NOWPayments: still requested, nothing credited');
    // Once NOWPayments answers with the same payment, it is credited (its unverified figures then
    // still need the owner's shortfall entry before it settles).
    await run();
    eq([o5.status, held(o5).status, held(o5).approval.status], ['captured', 'credited', 'done'], 'unchanged and still finished: credited after the recheck');
    eq(np.settleStop(o5), 'fee', 'it settles only once the owner records what arrived');
    ok(db.auditLog.some((x) => x.action === 'finance_nowpayments_held_credited' && x.targetId === o5.id && x.after?.recheckedWithNowPayments), 'audited as rechecked');
    eq(tokens(), 2000, 'exactly one more order of Tokens');
    // A refused recheck can be requested again, or refused.
    ok(np.decideHeld(db, U(db, OWNER), o2.id, 'refuse', 'Returning it, the amount changed').ok && np.owedOf(o2).some((x) => x.kind === 'shortfall' && x.status === 'open'), 'the owner refuses after a failed recheck: owed back');
    eq(journal.verify(db), [], 'the books balance');
  }

  // ---------------- 17. several held payments on one order, and unknown amounts ----------------
  {
    const db = world();
    const later = ((t) => () => (t += 3 * 60000))(Date.now());
    const run = (fetchImpl = api.fetchImpl) => np.sync(() => db, () => {}, { fetchImpl, nowMs: later() });
    const tokens = () => { const b = finance.poolBalances(db, ALPHA.id); return b.funded + b.funded_pending; };
    const OWN = () => U(db, OWNER);
    const q = help.quoteText(1299, 'usdterc20');
    // Two payments of the same order, each held for its own reason.
    const o = await order(db, api, 'USDT');
    const r1 = api.pay(o, {});
    r1.is_fee_paid_by_user = false;
    ipn(db, r1); await run();
    const pid1 = String(r1.payment_id);
    const first = JSON.parse(JSON.stringify(np.holdFor(o, pid1)));
    eq([o.status, np.openHolds(o).length, first.why], ['created', 1, 'fees'], 'first payment held');
    const r2 = api.pay(o, {});
    delete r2.outcome_amount;
    ipn(db, r2); await run();
    const pid2 = String(r2.payment_id);
    eq([o.status, np.openHolds(o).map((h) => [h.paymentId, h.why])], ['created', [[pid1, 'fees'], [pid2, 'unverified']]], 'second payment held separately; the first hold is still there');
    eq(np.holdFor(o, pid1), first, 'the first hold is unchanged (not overwritten)');
    eq(o.nowpayments.shortfallHold, undefined, 'no single hold field is used');
    // Repeated notifications and job runs never add or replace a hold.
    ipn(db, r1); ipn(db, r2); ipn(db, r1);
    await run(); await run();
    eq(np.holdsOf(o).length, 2, 'repeated notifications and runs: still exactly two holds');
    eq(np.holdFor(o, pid1), first, 'the first hold is still unchanged');
    // A repeated deposit to the first payment's address is owed back, never held over another.
    const r3 = api.pay(o, { parent: pid1 });
    ipn(db, r3); await run();
    eq([np.holdsOf(o).length, np.owedOf(o).filter((x) => x.paymentId === String(r3.payment_id)).map((x) => x.kind)], [2, ['repeat']], 'a repeated deposit: owed back, the two holds untouched');
    // The admin page lists each held payment with its own id and forms.
    const fh = require('../lib/financehtml');
    const panel = String(fh.nowpaymentsPanel(db, true, ''));
    ok(panel.includes('name="paymentId" value="' + pid1 + '"') && panel.includes('name="paymentId" value="' + pid2 + '"'), 'Admin → Finance shows both held payments, each with its own forms');
    ok(!/name="amount"/.test(panel), 'no amount field while NOWPayments reported a valid amount for each');
    // Deciding needs the payment when several are held.
    ok(/Several payments of this order are held/.test(np.decideHeld(db, OWN(), o.id, 'refuse', 'Refusing one of the payments').error || ''), 'no payment id with two open holds: refused, choose which one');
    ok(/No payment of this order/.test(np.decideHeld(db, OWN(), o.id, 'refuse', 'Refusing a payment that is not held', Date.now(), { paymentId: String(r3.payment_id) }).error || ''), 'a payment id that is not held: refused');
    eq(np.openHolds(o).length, 2, 'nothing changed by the refused decisions');
    // Credit the second payment only: rechecked with NOWPayments, the first stays held.
    ok(np.decideHeld(db, OWN(), o.id, 'credit', 'Checked the second payment with NOWPayments', Date.now(), { paymentId: pid2 }).requested, 'credit requested for the second payment');
    eq([np.holdFor(o, pid1).approval, np.holdFor(o, pid2).approval.status], [undefined, 'requested'], 'only the chosen payment\'s credit is requested');
    await run();
    eq([o.status, np.holdFor(o, pid2).status, np.holdFor(o, pid1).status, tokens()], ['captured', 'credited', 'open', 1000], 'the second payment is credited once; the first is still held for a decision');
    // The first can no longer be credited (the order is paid); refusing it owes it back, the order stays paid.
    ok(/no longer waiting for payment/.test(np.decideHeld(db, OWN(), o.id, 'credit', 'Trying to credit the other one too', Date.now(), { paymentId: pid1 }).error || ''), 'crediting the other one too: refused (the order is paid)');
    const ref1 = np.decideHeld(db, OWN(), o.id, 'refuse', 'The order was paid by the other payment');
    ok(ref1.ok, 'with one open hold left, the payment id may be left out');
    eq([o.status, np.holdFor(o, pid1).status, np.holdFor(o, pid1).decision.amountSource, np.owedOf(o).filter((x) => x.paymentId === pid1).map((x) => [x.kind, x.amount, x.status])], ['captured', 'refused', 'nowpayments', [['shortfall', String(r1.actually_paid), 'open']]], 'first payment refused: its amount owed back on its own, the order stays paid');
    eq(np.owedOf(o).filter((x) => x.paymentId === pid2).length, 0, 'nothing owed for the credited payment');
    eq(tokens(), 1000, 'Tokens: exactly one order');

    // Missing, invalid or zero amounts: the refusal waits for a known amount.
    for (const [label, mutate] of [['missing', (h) => { delete h.api.actually_paid; }], ['invalid', (h) => { h.api.actually_paid = 'n/a'; }], ['zero', (h) => { h.api.actually_paid = '0'; }]]) {
      const ox = await order(db, api, 'USDT');
      const rx = api.pay(ox, {});
      rx.is_fee_paid_by_user = false;
      ipn(db, rx); await run();
      const h = np.holdFor(ox);
      mutate(h);
      const evidence = JSON.stringify(h);
      const flags = (db.finance.riskFlags || []).length;
      const r = np.decideHeld(db, OWN(), ox.id, 'refuse', 'Refusing it, the fees were not paid');
      ok(r.error && r.needsAmount && /not known/.test(r.error), label + ' amount: the refusal is not recorded (' + (r.error || '').slice(0, 60) + '…)');
      eq([ox.status, h.status, np.owedOf(ox).length, JSON.stringify(h), (db.finance.riskFlags || []).length], ['created', 'open', 0, evidence, flags], label + ' amount: still held, nothing owed, the order still open, the evidence unchanged');
      ok(String(require('../lib/paymenthtml').orderPage(db, U(db, ALPHA), ox)).includes('Your payment is being reviewed'), label + ' amount: the buyer still sees it under review');
      const row = String(require('../lib/financehtml').nowpaymentsPanel(db, true, '')).split('<tr>').find((x) => x.includes('value="' + h.paymentId + '"') && x.includes('hold-refuse')) || '';
      ok(/name="amount"[^>]*required/.test(row) && /did not report a valid amount/.test(row), label + ' amount: Admin → Finance asks for the amount that arrived');
      for (const bad of ['abc', '-1', '0', '0.0', '1e3', '1.2.3', '0.' + '1'.repeat(19)]) ok(/positive number/.test(np.decideHeld(db, OWN(), ox.id, 'refuse', 'Refusing with a typed amount', Date.now(), { amount: bad }).error || ''), label + ' amount: typed "' + bad + '" refused');
      eq([ox.status, h.status, np.owedOf(ox).length], ['created', 'open', 0], label + ' amount: invalid typed amounts change nothing');
      // Still not expired by the job while held.
      await run();
      eq(ox.status, 'created', label + ' amount: the job does not end the order while it is held');
      const done = np.decideHeld(db, OWN(), ox.id, 'refuse', 'Found 13.5 USDT arrived in the wallet', Date.now(), { amount: '13.5' });
      ok(done.ok, label + ' amount: refused with the amount the owner found');
      eq([ox.status, h.status, h.decision.owedAmount, h.decision.amountSource, np.owedOf(ox).map((x) => [x.kind, x.amount, x.status])], ['failed', 'refused', '13.5', 'owner', [['shortfall', '13.5', 'open']]], label + ' amount: owed back exactly what the owner entered; the order fails');
      ok(db.auditLog.some((x) => x.action === 'finance_nowpayments_held_refused' && x.targetId === ox.id && x.after?.amountSource === 'owner' && x.after?.owedAmount === '13.5'), label + ' amount: the audit names the amount and that the owner entered it');
    }
    // A typed amount must agree with a valid amount NOWPayments reported.
    const oy = await order(db, api, 'USDT');
    const ry = api.pay(oy, {});
    ry.is_fee_paid_by_user = false;
    ipn(db, ry); await run();
    ok(/NOWPayments reported/.test(np.decideHeld(db, OWN(), oy.id, 'refuse', 'Refusing with a different amount', Date.now(), { amount: '1' }).error || ''), 'a typed amount different from NOWPayments\' valid figure: refused');
    eq([oy.status, np.holdFor(oy).status], ['created', 'open'], 'nothing changed');
    ok(np.decideHeld(db, OWN(), oy.id, 'refuse', 'Refusing with the same amount typed', Date.now(), { amount: String(ry.actually_paid) }).ok && np.holdFor(oy).decision.amountSource === 'nowpayments', 'the same amount typed: accepted as NOWPayments\' figure');

    // Refusing one of two holds while the other is still open: the order stays open.
    const oz = await order(db, api, 'USDT');
    const z1 = api.pay(oz, {}); z1.is_fee_paid_by_user = false; ipn(db, z1); await run();
    const z2 = api.pay(oz, {}); z2.is_fee_paid_by_user = false; ipn(db, z2); await run();
    eq(np.openHolds(oz).length, 2, 'two held payments');
    ok(np.decideHeld(db, OWN(), oz.id, 'refuse', 'Refusing the first payment only', Date.now(), { paymentId: String(z1.payment_id) }).ok, 'the first refused');
    eq([oz.status, np.openHolds(oz).map((h) => h.paymentId), np.owedOf(oz).map((x) => x.paymentId)], ['created', [String(z2.payment_id)], [String(z1.payment_id)]], 'the order stays open while the second is held; only the first is owed back');
    await run();
    eq(oz.status, 'created', 'the job does not end it while the second is held');
    ok(np.decideHeld(db, OWN(), oz.id, 'refuse', 'Refusing the second payment too', Date.now(), { paymentId: String(z2.payment_id) }).ok, 'the second refused');
    eq([oz.status, np.owedOf(oz).map((x) => [x.paymentId, x.kind, x.status])], ['failed', [[String(z1.payment_id), 'shortfall', 'open'], [String(z2.payment_id), 'shortfall', 'open']]], 'then the order fails; each payment owed back on its own');
    ok(np.decideHeld(db, OWN(), oz.id, 'refuse', 'Refusing the same payment again', Date.now(), { paymentId: String(z1.payment_id) }).error, 'a decided hold is never decided again');
    eq(np.owedOf(oz).length, 2, 'never owed twice');
    // A hold saved before the list existed is still found and decided.
    const ol = await order(db, api, 'USDT');
    const rl = api.pay(ol, {}); rl.is_fee_paid_by_user = false; ipn(db, rl); await run();
    ol.nowpayments.shortfallHold = ol.nowpayments.holds[0]; delete ol.nowpayments.holds;
    eq(np.openHolds(ol).map((h) => h.paymentId), [String(rl.payment_id)], 'an older single hold is still read');
    const rl2 = api.pay(ol, {}); rl2.is_fee_paid_by_user = false; ipn(db, rl2); await run();
    eq([np.holdsOf(ol).map((h) => h.paymentId), ol.nowpayments.shortfallHold], [[String(rl.payment_id), String(rl2.payment_id)], undefined], 'a new hold keeps the older one in the list');
    eq(tokens(), 1000, 'no held payment added Tokens');
    eq(journal.verify(db), [], 'the books balance');
  }

  // ---------------- 18. under NOWPayments' minimum: no payment started (the order page) ----------------
  {
    on();
    const api = help.npApi({ apiKey: API_KEY });
    const db = world();
    db.settings.finance.packages = [{ id: 'pkg_5', priceCents: 599, tokens: 500, bonusTokens: 0, active: true }, { id: 'pkg_10', priceCents: 1299, tokens: 1000, bonusTokens: 0, active: true }, { id: 'pkg_20', priceCents: 2399, tokens: 2000, bonusTokens: 0, active: true }];
    const fa = require('../lib/financeAdmin'), real = fa.tokenSalesActive, ph = require('../lib/paymenthtml');
    fa.tokenSalesActive = () => true;
    try {
      const r = payments.createOrder(db, U(db, ALPHA), { packageId: 'pkg_5', providerName: 'nowpayments', coin: 'BTC', termsVersion: 'test' });
      ok(r.order, 'a 5 Token Bitcoin order: ' + JSON.stringify(r.error));
      api.refuse.btc = 9.27;
      const refused = await np.createInvoice(r.order, U(db, ALPHA), { fetchImpl: api.fetchImpl });
      ok(refused.error && refused.belowMinimum === true && !refused.record, 'NOWPayments refusing the invoice under its minimum (AMOUNT_MINIMAL_ERROR) is recognised');
      ok(!np.minimumRefusal({ status: 403, json: { code: 'INVALID_API_KEY', message: 'Invalid api key' } }) && !np.minimumRefusal({ status: 500, json: { message: 'less than minimal' } }) && !np.minimumRefusal({ status: 400, json: { message: 'bad request' } }), 'other refusals are not taken for the minimum');
      const o = r.order;
      eq(String(ph.orderPage(db, U(db, ALPHA), o)).match(/<h1>([^<]*)<\/h1>/)[1], 'Waiting for payment', 'before: an order with no payment page yet reads "Waiting for payment"');
      // What the pay route records (lib/paymentRoutes.js tooSmall), with NOWPayments' minimums.
      o.nowpaymentsMinimum = { coin: 'BTC', minCents: 927, at: new Date().toISOString() };
      np.setMinimumForTests('BTC', 927); np.setMinimumForTests('USDT', 100); np.setMinimumForTests('SOL', 800);
      const page = String(ph.orderPage(db, U(db, ALPHA), o));
      eq(page.match(/<h1>([^<]*)<\/h1>/)[1], 'No payment started', 'the order page says no payment was started');
      ok(!/Waiting for payment|waiting for the payment provider|Continue to NOWPayments|Cancel this payment|Payment page not created yet/i.test(page), 'and never that it waits for a payment, or offers to continue or cancel one');
      ok(/No payment was started, and nothing was charged/.test(page) && /below its minimum for Bitcoin \(BTC\), which is about \$9\.27 right now, so NOWPayments did not create a payment/.test(page) && /set by NOWPayments and changes with network fees/.test(page), 'it explains NOWPayments\' minimum for the coin, with NOWPayments\' figure');
      ok(/name="provider" value="nowpayments:USDT">/.test(page) && /name="provider" value="nowpayments:USDC_SOL">/.test(page) && /name="provider" value="nowpayments:SOL" disabled/.test(page) && !/value="nowpayments:BTC"><span/.test(page) && /name="packageId" value="pkg_5"/.test(page), 'the same package in another cryptocurrency (one known to be under its own minimum cannot be picked)');
      ok(/Choose a larger package in Bitcoin \(BTC\)/.test(page) && /name="packageId" value="pkg_10">/.test(page) && /name="packageId" value="pkg_20">/.test(page) && !/<button[^>]*name="packageId" value="pkg_5"/.test(page) && /name="provider" value="nowpayments:BTC"/.test(page), 'or a larger package in Bitcoin');
      ok(/name="acceptTerms" value="1" required/.test(page), 'terms not accepted yet: the box must be ticked');
      require('../lib/terms').accept(db, U(db, ALPHA), 'payments');
      ok(/<input type="hidden" name="acceptTerms" value="1">/.test(String(ph.orderPage(db, U(db, ALPHA), o))), 'terms already accepted (this version): not asked again');
      ok(/No payment started/.test(String(ph.ordersPage(db, U(db, ALPHA)))), 'Your orders says no payment was started too');
      // The minimum is NOWPayments' and changes: now below the price, the same coin can be tried again.
      np.setMinimumForTests('BTC', 500);
      const later = String(ph.orderPage(db, U(db, ALPHA), o));
      ok(/which is about \$5\.00 right now/.test(later) && /Try Bitcoin \(BTC\) again/.test(later) && /name="packageId" value="pkg_10">/.test(later), 'with NOWPayments\' current minimum below the price, "Try Bitcoin again" is offered');
      np.setMinimumForTests('BTC', 2000);
      ok(/name="packageId" value="pkg_10" disabled/.test(String(ph.orderPage(db, U(db, ALPHA), o))) && /name="packageId" value="pkg_20">/.test(String(ph.orderPage(db, U(db, ALPHA), o))), 'a larger package still under the current minimum cannot be picked');
      // A real invoice made later (the minimum dropped) is the normal order page again.
      o.nowpayments = { invoiceId: '4500000777', invoiceUrl: 'https://nowpayments.io/payment/?iid=4500000777', reuseUntil: new Date(Date.now() + 3600000).toISOString(), payments: [] };
      eq(String(ph.orderPage(db, U(db, ALPHA), o)).match(/<h1>([^<]*)<\/h1>/)[1], 'Waiting for payment', 'with a payment page, the order waits for payment as before');
    } finally { fa.tokenSalesActive = real; for (const c of ['BTC', 'USDT', 'SOL']) np.setMinimumForTests(c, null); }
  }

  eq(finance.poolIssues(world()), [], 'pools fine');
  console.log('TokenBlox NOWPayments checks passed (' + checks + ' checks)');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
