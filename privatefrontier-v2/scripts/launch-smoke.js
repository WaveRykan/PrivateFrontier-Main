'use strict';
// Public launch with NOWPayments (owner decision, October 2026: NOWPayments replaced Plisio as the
// only crypto provider): players buy Tokens with BTC or USDT (ERC-20), bought Tokens settle once
// NOWPayments' payout to TokenBlox's wallet is proven on the blockchain, cleared Tokens enter
// cash-prize matches, winnings go on hold and are then withdrawn, and the owner pays withdrawals
// by hand in USDT (ERC-20) and records each payout. No real money and no network: stand-ins
// answer for api.nowpayments.io and for Ethereum, and data/db.json is never touched.
//
//   Part A (in memory): the gates (nothing opens without NOWPAYMENTS_PUBLIC, the Token sales
//   switch and every condition; the payout wallets are a condition; payouts need
//   PAYOUTS_MANUAL_USDT), every payment outcome for a player (paid, duplicate notifications and
//   job runs, forged, unsigned and altered notifications, underpaid also when NOWPayments calls it
//   finished, partially paid, overpaid, a repeated deposit, another coin, another price, a second
//   payment, a lost notification found by its payment id, an expired payment, a delayed payment,
//   a refund the owner made by hand), settlement proven on Ethereum or confirmed by the owner, the
//   owner's business deposit through NOWPayments, Tokens never withdrawable, Ethereum address
//   checks, and the manual payout steps (start, confirm with the transaction hash, not sent) with
//   their refusals, proof of payment on Ethereum, and (A7) "not sent" safety: "not found" never
//   refunds; payout attempts and wallet nonces are recorded; a refund needs a final cancellation
//   that covers every attempt's nonce, seen identically by every node on two checks; delayed,
//   replaced, privately broadcast and late transfers; nodes that disagree, lag, fork or fail; one
//   payout at a time with the wallet nonce stored before sending; the full cancellation procedure;
//   no release without proof; and the address watched for 30 days after a refund.
//   The books (journal, backing, pools, payments) are checked after every part.
//   Part B (HTTP, the real server.js in a throw-away folder in sandbox money mode, which only
//   replaces the launch checklist and the country rules; NOWPayments, matches and payouts are the
//   real code): players buy through /wallet/buy → NOWPayments invoice → signed notification → the
//   payout job credits and settles; an underpaid order and a duplicate notification change
//   nothing; a 1v1 cash match and a 2v2 cash match are played with the bought Tokens; a disputed
//   cash match is decided by staff; winnings are held, released, and withdrawn to a USDT address;
//   the owner starts and confirms the payout with a two-step code; the books balance at the end.
//
//   node scripts/launch-smoke.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');

const API_KEY = 'np-launch-key-' + crypto.randomBytes(8).toString('hex');
const IPN_SECRET = 'np-launch-ipn-' + crypto.randomBytes(8).toString('hex');
const EDGE = 'launch-edge-secret-0123456789abcdef';
process.env.LEDGER_SECRET = process.env.LEDGER_SECRET || 'np-launch-ledger-key-0123456789abcdef';
process.env.PF_QUIET_SECURITY_LOG = '1';
process.env.NOWPAYMENTS_API_KEY = API_KEY;
process.env.NOWPAYMENTS_IPN_SECRET = IPN_SECRET;
process.env.PUBLIC_URL = 'https://tokenblox.example';
process.env.TRUST_PROXY = 'cloudflare';
process.env.CF_EDGE_SECRET = EDGE;
for (const k of ['NOWPAYMENTS_OWNER_TEST', 'NOWPAYMENTS_PUBLIC', 'NOWPAYMENTS_BTC_ADDRESS', 'NOWPAYMENTS_USDT_ADDRESS', 'NOWPAYMENTS_SOL_ADDRESS', 'NOWPAYMENTS_USDC_SOL_ADDRESS', 'NOWPAYMENTS_USDT_SOL_ADDRESS', 'NOWPAYMENTS_SOLANA_ADDRESS', 'SOL_RPC_URL', 'NOWPAYMENTS_IPN_IPS', 'PAYOUTS_MANUAL_USDT', 'NODE_ENV', 'TOKENBLOX_SANDBOX', 'TESTPAY_WEBHOOK_SECRET', 'ETH_RPC_URL', 'ETH_RPC_URL_2', 'ETH_MIN_CONFIRMATIONS', 'PAYOUT_FROM_ADDRESS', 'BTC_API_URL', 'BTC_API_URL_2']) delete process.env[k];

const APP = path.join(__dirname, '..');
const store = require('../lib/store');
const np = require('../lib/nowpayments');
const payments = require('../lib/payments');
const finance = require('../lib/finance');
const journal = require('../lib/journal');
const economy = require('../lib/economy');
const cash = require('../lib/cash');
const fa = require('../lib/financeAdmin');
const mfa = require('../lib/mfa');
const eth = require('../lib/eth');
const usdtCheck = require('../lib/usdtCheck');
const terms = require('../lib/terms');
const financeStore = require('../lib/financeStore');

let checks = 0;
const ok = (c, m) => { assert.ok(c, m); checks++; };
const eq = (a, b, m) => { assert.deepEqual(a, b, m); checks++; };
const DAY = 86400000;
const person = (n, username, extra = {}) => ({ id: 'usr_00000000000000' + String(n).padStart(2, '0'), username, displayName: username, discordId: '93000000000000' + String(n).padStart(4, '0'), accountStanding: 'good', connections: { roblox: { connected: true, userId: String(77000 + n), username: username + 'RBX' } }, onboarding: { completedAt: new Date(Date.now() - 30 * DAY).toISOString() }, notificationPreferences: {}, createdAt: new Date(Date.now() - 40 * DAY).toISOString(), residency: { code: 'IL', setAt: new Date().toISOString() }, ...extra });
const OWNER = person(1, 'Boss', { isAdmin: true, staffRole: 'owner' });
const ALPHA = person(11, 'Alpha'), BRAVO = person(12, 'Bravo');
const ADDR = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
// TokenBlox's payout wallet in these tests (PAYOUT_FROM_ADDRESS).
const PAYOUT_WALLET = '0x' + '11'.repeat(20);
// A request as it reaches the server through Cloudflare (verified edge, Israel).
const REQ = { headers: { 'cf-ipcountry': 'IL', 'x-tokenblox-edge': EDGE }, socket: { remoteAddress: '203.0.113.9' } };
function world() {
  const db = store.defaultDb();
  db.users = [structuredClone(OWNER), structuredClone(ALPHA), structuredClone(BRAVO)];
  store.normalizeDb(db);
  db.settings.finance = { ...(db.settings.finance || {}), packages: [{ id: 'pkg_10', priceCents: 1299, tokens: 1000, bonusTokens: 0, active: true }, { id: 'pkg_50', priceCents: 5699, tokens: 5000, bonusTokens: 0, active: true }] };
  db.settings.countries = { byCountry: { IL: { token_purchase: true, cash_match: true, withdrawal: true } } };
  economy.ensureLegacyBaseline(db);
  return db;
}
const U = (db, u) => db.users.find((x) => x.id === u.id);
const books = (db, where) => {
  const issues = [...journal.verify(db), ...economy.backingIssues(db), ...finance.poolIssues(db), ...payments.integrityIssues(db)];
  eq(issues.map((i) => i.key), [], where + ': books balanced and consistent');
};
// TokenBlox's payout wallets set in NOWPayments (where NOWPayments forwards each payment), and the
// address NOWPayments sends from.
const NP_USDT = '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359';
const NP_BTC = '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa';
const NP_HOT = '0x' + '22'.repeat(20);
const setWallets = () => Object.assign(process.env, { NOWPAYMENTS_USDT_ADDRESS: NP_USDT, NOWPAYMENTS_BTC_ADDRESS: NP_BTC });
// The Ethereum node stand-in that carries NOWPayments' payouts in the current part.
let chain = null;
// NOWPayments stand-in (api.nowpayments.io), its notification signature and signed notifications.
const npHelp = require('./helpers/nowpayments-api');
const sigOf = (body, secret = IPN_SECRET) => npHelp.sigOf(body, secret);
const notification = (rec) => npHelp.notification(rec, IPN_SECRET);
const npApi = () => npHelp.npApi({ apiKey: API_KEY });
const runSync = (db, api, nowMs = Date.now()) => np.sync(() => db, () => {}, { fetchImpl: api.fetchImpl, nowMs });
// NOWPayments reports a payment: its API knows it, its payout transaction reaches TokenBlox's USDT
// wallet on the stand-in chain (mined unless `mined: false`), and a signed notification arrives.
function paidAtNp(db, api, o, opts = {}) {
  const rec = api.pay(o, opts);
  if (rec.payout_hash && rec.pay_currency === 'usdterc20' && chain) chain.addTx(rec.payout_hash, { to: NP_USDT, cents: Math.round(rec.outcome_amount * 100), from: NP_HOT, block: opts.mined === false ? null : 980 });
  const note = notification(rec);
  const r = np.receiveIpn(db, note.raw, note.headers, '127.0.0.1');
  assert.equal(r.status, 200, 'notification accepted: ' + JSON.stringify(r));
  return { rec, ...note };
}
// Local stand-in for an Ethereum mainnet JSON-RPC node (ETH_RPC_URL / ETH_RPC_URL_2).
//   addTx(hash, opts) records a transaction: a USDT Transfer from `from` (the payout wallet by
//     default) to `to`, or with `cancel: true` a 0 ETH transaction from the payout wallet to itself
//     (no logs). `nonce` is the sender's nonce; `block: null` leaves it in this node's mempool
//     (known, not mined). A transaction that is never added is "private": this node never saw it.
//   mineTx(hash, block, time) mines a mempool transaction; dropTx(hash) forgets it.
//   eth_getTransactionCount: the payout wallet's count at a block is the highest mined nonce + 1
//     (at least minedNonce); "pending" also counts the mempool (at least pendingNonce).
//   headTime is the newest block's time (null = now); `down` makes every call fail.
function ethNode() {
  const node = { chainId: '0x1', latest: 1000, txs: new Map(), mempool: new Map(), blocks: new Map(), calls: 0, pendingNonce: 0, minedNonce: 0, headTime: null, down: false, blockHashSalt: '' };
  const hex = (n) => '0x' + Number(n).toString(16);
  node.blockHash = (bn) => '0x' + crypto.createHash('sha256').update(node.blockHashSalt + ':' + bn).digest('hex');
  // A cancellation is 0 ETH from `from` to itself with no data, unless cancelTo / value / input
  // say otherwise; a USDT transfer is a call to the token contract.
  const build = (hash, { to, cents, token = usdtCheck.USDT_CONTRACT, status = '0x1', block = 990, time = Math.ceil(Date.now() / 1000), from = PAYOUT_WALLET, nonce = null, cancel = false, cancelTo = null, value = '0x0', input = null }) => {
    const blockNumber = block === null ? null : hex(block);
    const amount = cancel ? '' : (BigInt(cents) * 10000n).toString(16).padStart(64, '0');
    const logs = cancel ? [] : [{ address: token, topics: [usdtCheck.TRANSFER_TOPIC, usdtCheck.topicFor(from), usdtCheck.topicFor(to)], data: '0x' + amount, removed: false, transactionHash: hash, blockNumber }];
    const tx = cancel ? { to: (cancelTo || from).toLowerCase(), value, input: input || '0x' } : { to: token.toLowerCase(), value: '0x0', input: '0xa9059cbb' + usdtCheck.topicFor(to).slice(2) + amount };
    return { from: from.toLowerCase(), nonce, time, tx, receipt: { transactionHash: hash, status, blockNumber, blockHash: blockNumber && node.blockHash(blockNumber), logs } };
  };
  const place = (hash, t, block, time) => {
    const blockNumber = hex(block), blockData = { number: blockNumber, timestamp: hex(Math.floor(time)) };
    t.receipt.blockNumber = blockNumber; t.receipt.blockHash = node.blockHash(blockNumber);
    for (const l of t.receipt.logs) l.blockNumber = blockNumber;
    node.blocks.set(blockNumber, blockData); t.block = blockData;
    node.mempool.delete(hash.toLowerCase()); node.txs.set(hash.toLowerCase(), t);
  };
  node.addTx = (hash, opts) => {
    const t = build(hash, opts);
    if (opts.block === null) { node.mempool.set(hash.toLowerCase(), t); return; }
    place(hash, t, opts.block ?? 990, opts.time ?? Math.ceil(Date.now() / 1000));
  };
  node.mineTx = (hash, block, time) => place(hash, node.mempool.get(hash.toLowerCase()), block, time);
  node.dropTx = (hash) => node.mempool.delete(hash.toLowerCase());
  const walletCount = (atBlock) => {
    let n = node.minedNonce;
    for (const t of node.txs.values()) if (t.from === PAYOUT_WALLET && t.nonce !== null && BigInt(t.receipt.blockNumber) <= BigInt(atBlock)) n = Math.max(n, t.nonce + 1);
    return n;
  };
  node.server = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => { b += c; });
    req.on('end', () => {
      node.calls++;
      const { id, method, params } = JSON.parse(b);
      if (node.down) { res.writeHead(502); res.end('bad gateway'); return; }
      const tx = (h) => node.txs.get(String(h).toLowerCase());
      const known = (h) => tx(h) || node.mempool.get(String(h).toLowerCase());
      let result = null;
      if (method === 'eth_chainId') result = node.chainId;
      else if (method === 'eth_blockNumber') result = hex(node.latest);
      else if (method === 'eth_getTransactionReceipt') result = tx(params[0])?.receipt || null;
      else if (method === 'eth_getTransactionByHash') { const t = known(params[0]); result = t ? { hash: params[0], from: t.from, to: t.tx.to, value: t.tx.value, input: t.tx.input, nonce: t.nonce === null ? undefined : hex(t.nonce), blockNumber: t.receipt.blockNumber } : null; }
      else if (method === 'eth_getBlockByNumber') result = params[0] === hex(node.latest) && !node.blocks.has(params[0]) ? { number: params[0], timestamp: hex(node.headTime ?? Math.floor(Date.now() / 1000)) } : node.blocks.get(params[0]) || null;
      else if (method === 'eth_getTransactionCount') {
        const minedNow = walletCount(node.latest);
        if (params[1] === 'pending') { let n = Math.max(minedNow, node.pendingNonce); for (const t of node.mempool.values()) if (t.from === PAYOUT_WALLET && t.nonce !== null) n = Math.max(n, t.nonce + 1); result = hex(n); }
        else result = hex(params[1] === 'latest' ? minedNow : walletCount(BigInt(params[1])));
      }
      // Logs of successful mined transactions only, as on the chain.
      else if (method === 'eth_getLogs') result = [...node.txs.values()].filter((t) => t.receipt.status === '0x1').flatMap((t) => t.receipt.logs).filter((l) => String(l.address).toLowerCase() === String(params[0].address).toLowerCase() && (!params[0].topics[2] || l.topics[2] === params[0].topics[2]) && BigInt(l.blockNumber) >= BigInt(params[0].fromBlock) && BigInt(l.blockNumber) <= BigInt(params[0].toBlock));
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });
  });
  node.listen = () => new Promise((r) => node.server.listen(0, '127.0.0.1', r)).then(() => 'http://127.0.0.1:' + node.server.address().port + '/');
  return node;
}

async function order(db, api, user, pkg = 'pkg_10', kind = 'tokens', amountCents = null) {
  const r = payments.createOrder(db, U(db, user), { packageId: pkg, kind, amountCents, providerName: 'nowpayments', coin: 'USDT', termsVersion: 'test' });
  assert.ok(r.order, JSON.stringify(r));
  const inv = await np.createInvoice(r.order, U(db, user), { fetchImpl: api.fetchImpl });
  assert.ok(inv.record, JSON.stringify(inv));
  r.order.nowpayments = inv.record;
  return r.order;
}
function ownerMfa(db) {
  const owner = U(db, OWNER), setup = mfa.beginSetup(owner);
  const r = mfa.confirmSetup(owner, mfa.codeAt(setup.secret, mfa.stepAt()));
  assert.ok(!r.error, JSON.stringify(r));
}
// Every launch condition met by this test's own setup (PostgreSQL finance storage is only reported
// by financeStore.status(); it is reported "in sync" here, and the real check is the production one).
function launchReady(db) {
  ownerMfa(db);
  financeStore.status = () => ({ enabled: true, ok: true });
}

(async () => {
  // ---------------- A1. the gates ----------------
  {
    const db = world();
    ok(!np.enabled() && !np.live(), 'the keys alone switch nothing on');
    process.env.NOWPAYMENTS_PUBLIC = '1';
    ok(np.enabled() && np.live() && payments.liveProviderConfigured(), 'NOWPAYMENTS_PUBLIC=1: NOWPayments is a live provider');
    ok(np.allowedFor(db, U(db, ALPHA)), 'players may use NOWPayments in public mode');
    ok(!np.allowedFor(db, U(db, ALPHA), 'capital') && np.allowedFor(db, U(db, OWNER), 'capital'), 'business deposits are the owner\'s alone');
    ok(!np.ownerBypass(db, U(db, OWNER)), 'without NOWPAYMENTS_OWNER_TEST the owner has no bypass either');
    ok(!fa.tokenSalesActive(db), 'Token sales stay closed until the owner switches them on');
    eq(payments.createOrder(db, U(db, ALPHA), { packageId: 'pkg_10', providerName: 'nowpayments', coin: 'USDT', termsVersion: 't' }).error, 'Buying Tokens is not available yet. Nothing was charged.', 'a player is refused on the server while Token sales are closed');
    eq(payments.createOrder(db, U(db, OWNER), { packageId: 'pkg_10', providerName: 'nowpayments', coin: 'USDT', termsVersion: 't' }).error, 'Buying Tokens is not available yet. Nothing was charged.', 'and so is the owner (no owner test)');
    eq(payments.createOrder(db, U(db, ALPHA), { packageId: 'pkg_10', providerName: 'plisio', coin: 'USDT', termsVersion: 't' }).error, 'That payment method is not available.', 'Plisio is not a payment method any more');
    const sales = () => Object.fromEntries(fa.tokenSalesChecklist(db).map((c) => [c.key, c.ok]));
    eq([sales().provider, sales().edge, sales().countries, sales().nowpayments_wallets, sales().storage, sales().mfa], [true, true, true, false, false, false], 'conditions: provider, edge and countries met; the payout wallets, PostgreSQL and the owner\'s two-step codes not yet');
    ok(/every condition/.test(fa.saveSettings(db, U(db, OWNER), { tokenSalesEnabled: '1' }).error || ''), 'Token sales cannot be switched on before every condition is met');
    launchReady(db);
    process.env.NOWPAYMENTS_USDT_ADDRESS = 'not-an-address';
    ok(!sales().nowpayments_wallets && /NOWPAYMENTS_USDT_ADDRESS/.test(np.walletProblem()), 'an invalid payout wallet does not count');
    setWallets();
    ok(Object.values(sales()).every(Boolean), 'every Token sales condition met');
    ok(!fa.saveSettings(db, U(db, OWNER), { tokenSalesEnabled: '1' }).error && fa.tokenSalesActive(db), 'the owner switches Token sales on');
    ok(payments.createOrder(db, U(db, ALPHA), { packageId: 'pkg_10', providerName: 'nowpayments', coin: 'USDT', termsVersion: 't' }).order, 'now a player can order with NOWPayments');
    ok(/crypto options shown/.test(payments.createOrder(db, U(db, ALPHA), { packageId: 'pkg_10', providerName: 'nowpayments', coin: 'USDT_TRX', termsVersion: 't' }).error || '') && /not available/.test(payments.createOrder(db, U(db, ALPHA), { packageId: 'pkg_10', providerName: 'nowpayments', coin: 'SOL', termsVersion: 't' }).error || ''), 'an unknown coin (USDT on Tron) is refused, and a Solana coin without its payout wallet too');
    // NOWPayments' minimum for a coin, once known, refuses a package below it before any invoice.
    np.setMinimumForTests('USDT', 2000);
    ok(/minimum/.test(payments.createOrder(db, U(db, BRAVO), { packageId: 'pkg_10', providerName: 'nowpayments', coin: 'USDT', termsVersion: 't' }).error || ''), 'a $12.99 package is refused for USDT below a $20 minimum');
    ok(payments.createOrder(db, U(db, BRAVO), { packageId: 'pkg_10', providerName: 'nowpayments', coin: 'BTC', termsVersion: 't' }).order, 'Bitcoin still works for it');
    np.setMinimumForTests('USDT', null);
    db.settings.finance.emergencyPause = true;
    ok(!np.allowedFor(db, U(db, ALPHA)) && !fa.tokenSalesActive(db), 'the emergency pause closes NOWPayments at once');
    db.settings.finance.emergencyPause = false;
    // Real money (cash matches and withdrawals) needs a payout method too.
    const launch = () => Object.fromEntries(fa.launchChecklist(db).map((c) => [c.key, c.ok]));
    ok(!launch().payouts, 'no payout method: real money cannot be switched on');
    process.env.PAYOUTS_MANUAL_USDT = '1';
    ok(!launch().payouts && !cash.payoutProvider(), 'PAYOUTS_MANUAL_USDT alone does not count: payouts need on-chain verification');
    process.env.ETH_RPC_URL = 'https://eth-mainnet.example/v2/key';
    ok(!launch().payouts && /PAYOUT_FROM_ADDRESS/.test(usdtCheck.setupProblem()), 'ETH_RPC_URL without PAYOUT_FROM_ADDRESS does not count');
    process.env.PAYOUT_FROM_ADDRESS = 'not-an-address';
    ok(!launch().payouts, 'an invalid PAYOUT_FROM_ADDRESS does not count');
    process.env.PAYOUT_FROM_ADDRESS = PAYOUT_WALLET;
    ok(launch().payouts && payments.payoutProviderConfigured() && cash.payoutProvider()[0] === 'manual_usdt', 'PAYOUTS_MANUAL_USDT + ETH_RPC_URL + PAYOUT_FROM_ADDRESS: manual USDT payouts count');
    process.env.ETH_RPC_URL = 'http://127.0.0.1:8545/';
    process.env.NODE_ENV = 'production';
    ok(!usdtCheck.configured() && !launch().payouts, 'in production the node must be https');
    delete process.env.NODE_ENV;
    for (const [v, want] of [['', 12], ['1', 12], ['11', 12], ['12', 12], ['30', 30], ['abc', 12]]) { process.env.ETH_MIN_CONFIRMATIONS = v; eq(usdtCheck.minConfirmations(), want, 'ETH_MIN_CONFIRMATIONS=' + JSON.stringify(v) + ' → ' + want + ' (never fewer than 12)'); }
    delete process.env.ETH_MIN_CONFIRMATIONS;
    for (const k of ['PAYOUTS_MANUAL_USDT', 'ETH_RPC_URL', 'PAYOUT_FROM_ADDRESS']) delete process.env[k];
  }

  // ---------------- A2. every payment outcome for a player ----------------
  const api = npApi();
  {
    // Settlement is proven on Ethereum: a local node stand-in carries NOWPayments' payouts.
    chain = ethNode();
    process.env.ETH_RPC_URL = await chain.listen();
    const db = world();
    launchReady(db);
    fa.saveSettings(db, U(db, OWNER), { tokenSalesEnabled: '1' });
    ok(fa.tokenSalesActive(db), 'Token sales on');
    let t = Date.now();
    const later = () => (t += 3 * 60000);
    // Paid in full; the notification twice, the job three times: credited once.
    const o1 = await order(db, api, ALPHA);
    eq(o1.totalCents, 1299, 'the order is the package price (TokenBlox pays NOWPayments\' fee: no surcharge)');
    const inv = api.invoices.get(o1.nowpayments.invoiceId);
    eq([inv.price_amount, inv.price_currency, inv.pay_currency, inv.order_id, inv.is_fixed_rate, inv.is_fee_paid_by_user, inv.ipn_callback_url], [12.99, 'usd', 'usdterc20', o1.id, true, true, 'https://tokenblox.example/api/payments/webhook/nowpayments'], 'invoice: the exact USD total, USDT ERC-20 only, fixed rate, every fee paid by the buyer, TokenBlox\'s notification address');
    const q = npHelp.quoteText(1299, 'usdterc20');
    ok(/^https:\/\/nowpayments\.io\//.test(o1.nowpayments.invoiceUrl) && payments.reusable(o1), 'the payment page is on nowpayments.io and a retry goes back to it');
    const p1 = paidAtNp(db, api, o1, { mined: false });
    eq(np.receiveIpn(db, p1.raw, p1.headers, '127.0.0.1').message, 'Already recorded.', 'a repeated notification is recognised');
    eq(o1.status, 'created', 'a notification alone credits nothing');
    await runSync(db, api, later()); await runSync(db, api, later()); await runSync(db, api, later());
    eq(o1.status, 'captured', 'confirmed through NOWPayments\' API');
    eq(finance.poolBalances(db, ALPHA.id).funded_pending, 1000, '10 Tokens credited once, clearing (no business funds yet: not instant)');
    eq(journal.journal(db).filter((e) => e.idemKey === 'order:' + o1.id + ':captured').length, 1, 'one capture in the journal');
    eq([o1.nowpayments.fee?.status, o1.nowpayments.fee?.feeCents, o1.nowpayments.fee?.buyerFee], ['ok', 0, '1.19485'], 'the buyer paid ' + q.total + ' USDT (12.99 + 1.5% fee ' + q.service + ' + network ' + q.network + '); the full price arrived: TokenBlox\'s cost $0');
    eq(String(p1.rec.pay_amount), '14.18485', 'NOWPayments asked the buyer for the price plus every fee');
    ok(!o1.settledAt && o1.nowpayments.proof?.state === 'pending', 'not settled while the payout to the wallet is unconfirmed: ' + JSON.stringify(o1.nowpayments.proof));
    chain.mineTx(p1.rec.payout_hash, 980, Math.ceil(Date.now() / 1000));
    await runSync(db, api, later());
    ok(o1.settledAt, 'settled once the payout to TokenBlox\'s wallet is confirmed on Ethereum');
    eq([finance.poolBalances(db, ALPHA.id).funded, finance.poolBalances(db, ALPHA.id).funded_pending], [1000, 0], 'Alpha\'s Tokens are cleared: usable for cash matches');
    eq(journal.balance(db, 'expense:provider_fees'), 0, 'no fee is booked against TokenBlox: the buyer paid them all');
    eq(journal.balance(db, 'provider:nowpayments:settled'), 1299, 'settled money = the full $12.99 that reached the wallet');
    // Forged, unsigned and altered notifications are refused and change nothing.
    eq(np.receiveIpn(db, p1.raw, { 'x-nowpayments-sig': sigOf(JSON.parse(p1.raw), 'not-the-ipn-secret-0123456789') }, '127.0.0.1').status, 401, 'wrong secret refused');
    eq(np.receiveIpn(db, p1.raw, {}, '127.0.0.1').status, 401, 'no signature refused');
    eq(np.receiveIpn(db, p1.raw.replace(/"actually_paid":[0-9.]+/, '"actually_paid":99'), p1.headers, '127.0.0.1').status, 401, 'a body changed after signing is refused');
    // Underpaid, even when NOWPayments' own tolerance calls it finished: no Tokens.
    const o2 = await order(db, api, BRAVO);
    paidAtNp(db, api, o2, { paid: '12.000000' });
    await runSync(db, api, later());
    eq([o2.status, finance.poolBalances(db, BRAVO.id).funded_pending, finance.poolBalances(db, BRAVO.id).funded], ['created', 0, 0], 'underpaid: no Tokens');
    ok(/Underpaid/.test(np.paymentsOf(o2)[0].review || ''), 'the owner is told to check it: ' + np.paymentsOf(o2)[0].review);
    // Partially paid: no Tokens, the owner is told to return it.
    const o3 = await order(db, api, BRAVO);
    paidAtNp(db, api, o3, { status: 'partially_paid', paid: '3.000000' });
    await runSync(db, api, later());
    eq(o3.status, 'created', 'partially paid: no Tokens');
    ok((db.finance.riskFlags || []).some((f) => f.type === 'nowpayments_partial_payment' && f.detail.includes(o3.id)), 'partial payment flagged for a manual return');
    // Overpaid: the order's Tokens only, and the owner is told.
    const o4 = await order(db, api, BRAVO);
    paidAtNp(db, api, o4, { paid: '20.000000' });
    await runSync(db, api, later());
    eq([o4.status, finance.poolBalances(db, BRAVO.id).funded], ['cleared', 1000], 'overpaid: the package\'s Tokens only (settled and cleared)');
    ok((db.finance.riskFlags || []).some((f) => f.type === 'nowpayments_overpaid'), 'overpayment flagged');
    // A repeated deposit to an earlier payment's address is never credited automatically.
    const o5 = await order(db, api, BRAVO);
    paidAtNp(db, api, o5, { parent: '6000000002' });
    await runSync(db, api, later());
    eq(o5.status, 'created', 'repeated deposit: not credited');
    // Paid in another coin (a wrong-asset deposit): never credited.
    const o6 = await order(db, api, BRAVO);
    paidAtNp(db, api, o6, { coinCode: 'btc' });
    await runSync(db, api, later());
    eq(o6.status, 'created', 'another coin: not credited');
    // A payment whose price is not the order total: never credited.
    const o7 = await order(db, api, BRAVO);
    paidAtNp(db, api, o7, { price: '1.00' });
    await runSync(db, api, later());
    eq(o7.status, 'created', 'another price: not credited');
    // A second finished payment for an order already paid: owed back, never a second credit.
    paidAtNp(db, api, o1, {});
    await runSync(db, api, later());
    eq(journal.journal(db).filter((e) => e.idemKey === 'order:' + o1.id + ':captured').length, 1, 'a second payment never credits twice');
    // Money received but not used for Tokens is owed back, never credited.
    eq(np.view(db).owedOpen.map((r) => [r.order.id, r.owed.kind, r.owed.amount]), [[o1.id, 'extra', '14.18485'], [o2.id, 'partial', '12'], [o3.id, 'partial', '3'], [o4.id, 'overpaid', '5.81515'], [o5.id, 'repeat', '14.18485'], [o6.id, 'review', '0.00021596'], [o7.id, 'review', '14.18485']], 'each received-but-unused amount is owed back');
    const owed = np.view(db).owedOpen[0];
    ok(np.recordOwedReturned(db, U(db, OWNER), owed.order.id, owed.owed.id, '0x' + 'ab'.repeat(32), 'Returned 14.18485 USDT to the address Alpha gave Support').ok, 'the owner records a return');
    eq(np.recordOwedReturned(db, U(db, OWNER), owed.order.id, owed.owed.id, '0x' + 'ab'.repeat(32), 'Returned 14.18485 USDT to the address again').error, 'This amount is already returned.', 'once');
    // A lost notification: the owner adds the payment id from NOWPayments' dashboard; NOWPayments'
    // answer must still name this order.
    const o8 = await order(db, api, ALPHA);
    const lost = api.pay(o8, {});
    chain.addTx(lost.payout_hash, { to: NP_USDT, cents: Math.round(lost.outcome_amount * 100), from: NP_HOT, block: 980 });
    await runSync(db, api, later());
    eq(o8.status, 'created', 'nothing is known without a notification');
    ok(np.addPaymentId(db, U(db, OWNER), o8.id, String(lost.payment_id), 'Alpha says they paid; id from the dashboard').ok, 'the owner adds the payment id');
    eq(np.addPaymentId(db, U(db, OWNER), o2.id, String(lost.payment_id), 'the same id for another order').error, 'That payment id belongs to another order.', 'one order per payment id');
    await runSync(db, api, later());
    ok(['captured', 'settled', 'cleared'].includes(o8.status), 'credited after NOWPayments confirmed it: ' + o8.status);
    // A refund the owner made by hand: the Tokens go back.
    const r = np.recordManualRefund(db, U(db, OWNER), o4.id, 'Refunded from the wallet at the player\'s request');
    ok(r.ok && o4.status === 'refunded', 'refund recorded');
    eq(finance.poolBalances(db, BRAVO.id).funded, 0, 'the refunded order\'s Tokens are gone');
    eq(np.recordManualRefund(db, U(db, OWNER), o4.id, 'Refunded from the wallet again by mistake').error, 'This refund is already recorded.', 'a refund is recorded once');
    ok(np.recordManualRefund(db, U(db, ALPHA), o1.id, 'not the owner trying this').error, 'only the owner records refunds');
    ok(payments.onHold(db, BRAVO.id), 'the refund puts a payment hold on the account');
    payments.liftSettledHolds(db);
    ok(!payments.onHold(db, BRAVO.id), 'nothing was spent, so the hold ends on the next tick');
    // Expired with nothing paid: the order waits for its invoice to end, then fails; a payment
    // NOWPayments confirms later is still checked and credited once (delayed payment).
    const o9 = await order(db, api, BRAVO);
    paidAtNp(db, api, o9, { status: 'expired', paid: '0' });
    await runSync(db, api, later());
    eq(o9.status, 'created', 'an expired payment does not end the order while its invoice can still be used');
    await runSync(db, api, Date.now() + np.FAIL_AFTER_MS + 60000);
    eq(o9.status, 'failed', 'a day later, nothing under way: the order failed');
    paidAtNp(db, api, o9, {});
    await runSync(db, api, Date.now() + np.FAIL_AFTER_MS + 5 * 60000);
    eq([o9.status === 'failed', journal.journal(db).filter((e) => e.idemKey === 'order:' + o9.id + ':captured').length], [false, 1], 'a delayed payment is still credited, once');
    // Tokens are never withdrawable: withdrawals come only from Real Money winnings.
    eq(cash.cashBalances(db, ALPHA.id).available, 0, 'bought Tokens are not Real Money');
    books(db, 'A2');
  }

  // ---------------- A3. the owner's business deposit through NOWPayments; instant Tokens ----------------
  {
    const db = world();
    launchReady(db);
    fa.saveSettings(db, U(db, OWNER), { tokenSalesEnabled: '1' });
    ok(payments.createOrder(db, U(db, ALPHA), { kind: 'capital', amountCents: 50000, providerName: 'nowpayments', coin: 'USDT', termsVersion: 'owner' }).error, 'a player cannot pay business money in');
    const dep = await order(db, api, OWNER, null, 'capital', 50000);
    eq([dep.kind, dep.totalCents], ['capital', 50000], '$500 business deposit');
    ok(/business deposit/.test(np.invoiceParams(dep).order_description), 'named as a deposit on NOWPayments\' page');
    paidAtNp(db, api, dep, {});
    await runSync(db, api, Date.now() + 10 * 60000);
    eq(journal.balance(db, 'equity:owner_capital'), -50000, 'booked as owner capital');
    ok(dep.settledAt, 'settled once its payout reached the wallet');
    ok(economy.position(db).available > 0, 'business funds available: ' + economy.position(db).available);
    // With business funds covering it, a player's purchase is usable at once.
    const o = await order(db, api, ALPHA, 'pkg_50');
    paidAtNp(db, api, o, { mined: false });
    await runSync(db, api, Date.now() + 20 * 60000);
    eq([o.instant, finance.poolBalances(db, ALPHA.id).funded], [true, 5000], 'instant Tokens when business funds cover them');
    // Without the blockchain check, the owner confirms by hand that a payment reached the wallet.
    const keep = process.env.ETH_RPC_URL; delete process.env.ETH_RPC_URL;
    const o2 = await order(db, api, BRAVO, 'pkg_50');
    paidAtNp(db, api, o2, {});
    await runSync(db, api, Date.now() + 30 * 60000);
    ok(o2.status === 'captured' && np.settleStop(o2) === 'manual', 'credited; settlement waits for the owner');
    ok(/transaction/.test(np.confirmReceived(db, U(db, OWNER), o2.id, 'abc', 'Checked the wallet').error || ''), 'a transaction is required');
    ok(np.confirmReceived(db, U(db, OWNER), o2.id, '0x' + 'cd'.repeat(32), 'Checked the USDT wallet in Etherscan').ok, 'the owner confirms it arrived');
    await runSync(db, api, Date.now() + 40 * 60000);
    ok(o2.settledAt, 'then it settles');
    process.env.ETH_RPC_URL = keep;
    books(db, 'A3');
  }

  // ---------------- A4. Ethereum addresses ----------------
  {
    eq(eth.keccak256(''), 'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470', 'Keccak-256 of nothing');
    for (const a of ['0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed', '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359', '0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB', '0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb']) eq([eth.checksumAddress(a), eth.addressProblem(a)], [a, ''], 'EIP-55 example ' + a);
    ok(/typo/.test(eth.addressProblem('0x5aaeb6053F3E94C9b9A09f33669435E7Ef1BeAed')), 'a wrong checksum (one letter case changed) is a typo');
    eq(eth.addressProblem(ADDR.toLowerCase()), '', 'an all-lower-case address has no checksum and is accepted');
    for (const bad of ['', '0x123', ADDR + '0', 'bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh', 'TQrY8tryqsYVCYS3MFbtffiPp2ccyn4STm', '0x' + '0'.repeat(40)]) ok(eth.addressProblem(bad), 'refused: ' + JSON.stringify(bad));
  }

  // ---------------- A5. cash match with bought Tokens → winnings → manual USDT payout ----------------
  {
    process.env.PAYOUTS_MANUAL_USDT = '1';
    // Manual payouts are verified on Ethereum: a local node stand-in and the payout wallet.
    const node = ethNode();
    process.env.ETH_RPC_URL = await node.listen();
    process.env.PAYOUT_FROM_ADDRESS = PAYOUT_WALLET;
    // The same node carries NOWPayments' payouts to TokenBlox's wallet.
    chain = node;
    const db = world();
    launchReady(db);
    fa.saveSettings(db, U(db, OWNER), { tokenSalesEnabled: '1' });
    const dep = await order(db, api, OWNER, null, 'capital', 50000);
    paidAtNp(db, api, dep);
    await runSync(db, api, Date.now() + 30 * 60000);
    for (const p of [ALPHA, BRAVO]) { const o = await order(db, api, p, 'pkg_50'); paidAtNp(db, api, o); }
    await runSync(db, api, Date.now() + 40 * 60000);
    eq([finance.poolBalances(db, ALPHA.id).funded, finance.poolBalances(db, BRAVO.id).funded], [5000, 5000], 'both players hold 50 cleared Tokens');
    ok(!fa.saveSettings(db, U(db, OWNER), { realMoneyEnabled: '1' }).error && fa.realMoneyActive(db), 'every launch condition met: the owner switches real money on');
    for (const p of [ALPHA, BRAVO]) { terms.accept(db, U(db, p), 'cash', REQ); terms.accept(db, U(db, p), 'withdrawals', REQ); }
    const match = { id: 'mat_launch000000001', mode: '1v1', prizeCurrency: 'USD', creatorId: ALPHA.id, joinerId: BRAVO.id, status: 'active', createdAt: new Date().toISOString() };
    db.matches.push(match);
    ok(cash.lockStake(db, match, U(db, ALPHA), 4000, { req: REQ, source: 'tokens' }).ok, 'Alpha stakes 40 bought Tokens');
    ok(cash.lockStake(db, match, U(db, BRAVO), 4000, { req: REQ, source: 'tokens' }).ok, 'Bravo stakes 40 bought Tokens');
    eq(finance.poolBalances(db, ALPHA.id).funded, 1000, 'the stake left the Token wallet');
    match.status = 'settled';
    ok(cash.settleCash(db, match, [ALPHA.id]).ok, 'Alpha wins');
    eq(cash.cashBalances(db, ALPHA.id).hold, 7200, '$80 escrow → $72 winnings (10% fee), on hold');
    ok(/minimum withdrawal|\$0\.00 available/.test(cash.withdrawalProblem(db, U(db, ALPHA), 2000, { req: REQ }) || ''), 'held winnings cannot be withdrawn yet');
    cash.releaseHolds(db, Date.now() + 4 * DAY);
    eq(cash.cashBalances(db, ALPHA.id).available, 7200, 'released after the hold');
    ok(/payout method/.test(cash.requestWithdrawal(db, U(db, ALPHA), 2000, { req: REQ }).error || ''), 'a payout address comes first');
    ok(/typo/.test(cash.setPayoutDestination(db, U(db, ALPHA), { provider: 'manual_usdt', account: '0x5aaeb6053F3E94C9b9A09f33669435E7Ef1BeAed' }).error || ''), 'a mistyped address is refused');
    const dest = cash.setPayoutDestination(db, U(db, ALPHA), { provider: 'manual_usdt', label: 'USDT (Ethereum, ERC-20)', account: ADDR.toLowerCase() });
    eq([dest.destination.account, dest.destination.accountHint], [ADDR, '0x5aAe…eAed'], 'stored in its checksummed form');
    const wr = cash.requestWithdrawal(db, U(db, ALPHA), 2000, { req: REQ, requestKey: 'wk_1' });
    ok(wr.ok, JSON.stringify(wr));
    const w = wr.withdrawal;
    eq([w.status, w.tokenbloxFeeCents, w.payoutCents], ['approved', 300, 1700], '$20 → $3 fee → $17 to send');
    eq(cash.requestWithdrawal(db, U(db, ALPHA), 2000, { req: REQ, requestKey: 'wk_1' }).duplicate, true, 'one request per key');
    // Manual payout steps and their refusals. Nothing starts without on-chain verification.
    const job = () => cash.verifyManualPayouts(() => db, () => {});
    const paidEntries = (wid) => journal.journal(db).filter((e) => e.kind === 'payout_completed' && e.refs.withdrawalId === wid);
    const failedEntries = (wid) => journal.journal(db).filter((e) => e.kind === 'payout_failed' && e.refs.withdrawalId === wid);
    ok(/Only the owner/.test(cash.startManualPayout(db, U(db, BRAVO), w.id).error), 'only the owner pays out');
    for (const k of ['PAYOUT_FROM_ADDRESS', 'ETH_RPC_URL']) {
      const saved = process.env[k]; delete process.env[k];
      ok(new RegExp(k).test(cash.startManualPayout(db, U(db, OWNER), w.id).error || '') && w.status === 'approved', 'without ' + k + ' no payout can start');
      process.env[k] = saved;
    }
    ok(cash.startManualPayout(db, U(db, OWNER), w.id).ok, 'owner starts the payout');
    eq([w.status, w.manualPayout.address, w.manualPayout.amountUsdt], ['processing', ADDR, '17.00'], 'sending exactly 17.00 USDT to the saved address');
    // The payout wallet's nonce is stored before anything may be sent.
    eq([w.manualPayout.phase, w.manualPayout.startNonce], ['preparing', undefined], 'a started payout is prepared first');
    ok(/still being prepared/.test(cash.confirmManualPayout(db, U(db, OWNER), w.id, { txHash: '0x' + 'ab'.repeat(32), amountUsdt: '17.00', networkFee: '1' }).error || ''), 'no transaction can be recorded before the wallet\'s nonce is stored');
    node.pendingNonce = 1;
    await job();
    ok(w.manualPayout.phase === 'preparing' && /waiting to be mined/.test(w.manualPayout.prepareProblem || ''), 'a payout wallet with a transaction waiting cannot be prepared');
    node.pendingNonce = 0;
    await job();
    eq([w.manualPayout.phase, w.manualPayout.startNonce, w.manualPayout.prepareProblem], ['send', 0, undefined], 'prepared: nonce 0 is stored, then the owner is told to send');
    ok((db.auditLog || []).some((e) => e.targetId === w.id && e.action === 'withdrawal_manual_prepared' && e.after.startNonce === 0), 'the stored nonce is audited');
    ok(cash.cancelWithdrawal(db, U(db, ALPHA), w.id).error, 'the player can no longer cancel it');
    ok(/transaction hash/.test(cash.confirmManualPayout(db, U(db, OWNER), w.id, { txHash: '0x123', amountUsdt: '17', networkFee: '1.20' }).error), 'a hash is 0x + 64 hex');
    const hash = '0x' + crypto.randomBytes(32).toString('hex');
    ok(/exactly 17.00 USDT/.test(cash.confirmManualPayout(db, U(db, OWNER), w.id, { txHash: hash, amountUsdt: '16.99', networkFee: '1.20' }).error), 'the amount sent must be the payout');
    ok(/network fee/.test(cash.confirmManualPayout(db, U(db, OWNER), w.id, { txHash: hash, amountUsdt: '17', networkFee: 'lots' }).error), 'the network fee is a dollar amount');
    eq(cash.MANUAL_CHECKS, undefined, 'there is no checklist way to mark a payout paid');
    const claimed = cash.confirmManualPayout(db, U(db, OWNER), w.id, { txHash: hash, amountUsdt: '17.00', networkFee: '1.20', checks: { chk_success: '1', chk_token: '1', chk_to: '1', chk_amount: '1', chk_confirmed: '1' } });
    ok(claimed.ok && claimed.pending && !claimed.completed, 'the hash is only a claim, whatever else the form sends');
    eq([w.status, w.payoutRef, paidEntries(w.id).length], ['processing', undefined, 0], 'nothing is paid on the hash alone');
    node.addTx(hash, { to: ADDR, cents: 1700, block: 995 });
    await job();
    eq([w.status, w.manualPayout.verification.reason], ['processing', 'Waiting for confirmations (6 of 12).'], 'found on Ethereum, waiting for 12 confirmations');
    node.latest = 1010;
    eq(await job(), 1, 'job: verified');
    eq([w.status, w.payoutRef, w.actualFeeCents, w.netFeeCents], ['completed', hash, 120, 180], 'paid; the $1.20 network fee is TokenBlox\'s cost out of the $3 fee');
    eq(paidEntries(w.id).map((e) => [e.refs.payoutRef, e.refs.verification, e.refs.source]), [[hash, 'verified_onchain', 'manual']], 'the journal entry itself carries the transaction hash');
    eq(journal.balance(db, 'payout:in_flight'), 0, 'nothing left in flight');
    eq(cash.cashBalances(db, ALPHA.id).available, 5200, '$52 of winnings left');
    ok(/completed, not processing/.test(cash.confirmManualPayout(db, U(db, OWNER), w.id, { txHash: hash, amountUsdt: '17', networkFee: '1' }).error || ''), 'a payout is confirmed once');
    ok(/completed, not processing/.test(cash.failManualPayout(db, U(db, OWNER), w.id, 'Changed my mind about this one').error || ''), 'a paid payout can never be marked "not sent"');
    // A7 starts each "not sent" case from this point: Alpha holds $52 and nothing is in flight.
    const base7 = structuredClone(db);

    // A second payout two days later: "not sent" refunds only after Ethereum shows nothing was sent.
    await new Promise((r) => setTimeout(r, 1100)); // the first payout's block is from before this request
    eq(cash.requestWithdrawal(db, U(db, ALPHA), 2000, { req: REQ, requestKey: 'wk_2' }).error, 'You reached the number of withdrawals allowed in 24 hours.', 'the daily limit still applies');
    const w2r = cash.requestWithdrawal(db, U(db, ALPHA), 2000, { req: REQ, requestKey: 'wk_3', nowMs: Date.now() + 2 * DAY });
    ok(w2r.ok, 'second withdrawal: ' + (w2r.error || 'ok'));
    {
      const w2 = w2r.withdrawal;
      const ns = () => w2.manualPayout.notSent || {};
      const balance = () => cash.cashBalances(db, ALPHA.id).available;
      ok(cash.startManualPayout(db, U(db, OWNER), w2.id).ok, 'started');
      await job();
      ok(/already recorded/.test(cash.confirmManualPayout(db, U(db, OWNER), w2.id, { txHash: hash, amountUsdt: '17.00', networkFee: '1' }).error), 'a transaction hash is used once');
      // A recorded transaction being checked blocks "not sent".
      const failedTx = '0x' + crypto.randomBytes(32).toString('hex');
      ok(cash.confirmManualPayout(db, U(db, OWNER), w2.id, { txHash: failedTx, amountUsdt: '17.00', networkFee: '1' }).pending, 'a transaction is recorded');
      ok(/being checked on Ethereum/.test(cash.failManualPayout(db, U(db, OWNER), w2.id, 'Wallet was out of gas, nothing was sent').error || ''), '"not sent" is refused while a recorded transaction is being checked');
      node.addTx(failedTx, { to: ADDR, cents: 1700, block: 1001, status: '0x0', nonce: 0 });
      await job();
      ok(w2.manualPayout.verification.state === 'rejected' && /failed on the chain/.test(w2.manualPayout.verification.reason), 'the transaction failed on the chain: claim rejected');
      ok(/at least 10/.test(cash.failManualPayout(db, U(db, OWNER), w2.id, 'no').error), 'a reason is required');
      const req2 = cash.failManualPayout(db, U(db, OWNER), w2.id, 'Wallet was out of gas, nothing was sent');
      ok(req2.ok && req2.pending && req2.needsCancellation, '"not sent" is recorded as a request, and asks for a cancellation transaction');
      eq([w2.status, balance(), failedEntries(w2.id).length], ['processing', 3200, 0], 'no refund yet: the money stays in flight');
      // Not found on Ethereum for more than 30 minutes is not proof: held.
      const T = Date.now(), at = (min) => Math.floor((T + min * 60000) / 1000);
      const jobAt = (min) => { node.headTime = at(min); return cash.verifyManualPayouts(() => db, () => {}, { nowMs: T + min * 60000 }); };
      await jobAt(31);
      eq([ns().state, w2.status, balance()], ['needs_proof', 'processing', 3200], 'nothing found after 31 minutes is not enough: no refund without a cancellation');
      eq([w2.manualPayout.startNonce, w2.manualPayout.attempts.map((x) => [x.nonce, x.status])], [0, [[0, 'rejected']]], 'the nonce stored before sending and the failed attempt\'s nonce are recorded');
      eq(cash.requiredCancelNonce(w2), 0, 'the cancellation must use nonce 0 or higher');
      // The owner sends a cancellation (0 ETH from the payout wallet to itself, nonce 1) and records it.
      const cancel2 = '0x' + crypto.randomBytes(32).toString('hex');
      node.addTx(cancel2, { cancel: true, nonce: 1, block: 1011, time: at(32) });
      node.latest = 1022;
      ok(/payout transaction, not a cancellation/.test(cash.failManualPayout(db, U(db, OWNER), w2.id, 'Wallet was out of gas, nothing was sent', { cancelTxHash: failedTx }).error || ''), 'a payout attempt cannot be recorded as the cancellation');
      ok(cash.failManualPayout(db, U(db, OWNER), w2.id, 'Wallet was out of gas, nothing was sent', { cancelTxHash: cancel2 }).ok, 'the cancellation is recorded');
      ok(/already recorded/.test(cash.failManualPayout(db, U(db, OWNER), w2.id, 'Wallet was out of gas, nothing was sent', { cancelTxHash: cancel2 }).error || ''), 'the same cancellation is recorded once');
      await jobAt(33);
      eq([ns().state, ns().provenNonce, balance()], ['waiting', 1, 3200], 'proven once (12 confirmations): checked again 5 minutes later before refunding');
      await jobAt(36);
      eq([ns().state, balance()], ['waiting', 3200], 'not yet 5 minutes after the first proof');
      await jobAt(39);
      eq([ns().state, w2.status, balance(), failedEntries(w2.id).length], ['refunded', 'failed', 5200, 1], 'the same proof 5 minutes later: refunded once, into available Real Money');
      eq(await jobAt(40), 0, 'nothing left to check');
      eq(failedEntries(w2.id).length, 1, 'refunded only once');
      node.headTime = null;
    }
    books(db, 'A5');
    const steps = (db.auditLog || []).filter((e) => /^withdrawal_manual_/.test(e.action)).map((e) => e.action).sort();
    eq(steps, ['withdrawal_manual_claim_rejected', 'withdrawal_manual_claimed', 'withdrawal_manual_claimed', 'withdrawal_manual_not_sent', 'withdrawal_manual_not_sent_requested', 'withdrawal_manual_not_sent_updated', 'withdrawal_manual_prepared', 'withdrawal_manual_prepared', 'withdrawal_manual_started', 'withdrawal_manual_started', 'withdrawal_manual_verified'], 'every payout step is audited');

    // ---------------- A6. proof of payment on Ethereum (ETH_RPC_URL) ----------------
    {
      // The check itself, on hand-made node answers.
      const base = { txHash: '0x' + 'ab'.repeat(32), address: ADDR, payoutCents: 1700, notBeforeMs: Date.now() - 60000, from: PAYOUT_WALLET, minConf: 12 };
      const ev = (o = {}) => {
        const node = ethNode(); node.latest = o.latest ?? 1010;
        node.addTx(base.txHash, { to: o.to || ADDR, cents: o.cents ?? 1700, token: o.token, status: o.status, block: o.block ?? 990, time: o.time, from: o.from });
        const t = node.txs.get(base.txHash);
        if (o.removed) t.receipt.logs[0].removed = true;
        if (o.extraLog) t.receipt.logs.push(o.extraLog);
        return { chainId: o.chainId || '0x1', receipt: t.receipt, block: t.block, latest: '0x' + node.latest.toString(16) };
      };
      const st = (e, opts = {}) => usdtCheck.check(e, { ...base, ...opts });
      eq(usdtCheck.TRANSFER_TOPIC, '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', 'Transfer(address,address,uint256) topic');
      eq([st(ev()).state, st(ev()).detail.confirmations, st(ev()).detail.units], ['verified', 21, '17000000'], 'a successful 17.000000 USDT transfer to the address with 21 confirmations is verified');
      ok(/failed on the chain/.test(st(ev({ status: '0x0' })).reason) && st(ev({ status: '0x0' })).state === 'rejected', 'a failed transaction is rejected');
      ok(/another token/.test(st(ev({ token: '0x' + '22'.repeat(20) })).reason), 'another token to the right address is rejected');
      ok(/another address/.test(st(ev({ to: '0x' + '33'.repeat(20) })).reason), 'USDT to another address is rejected');
      ok(/sent 16.99 USDT; the payout is 17.00 USDT/.test(st(ev({ cents: 1699 })).reason), 'a smaller amount is rejected');
      ok(/sent 17.01 USDT/.test(st(ev({ cents: 1701 })).reason), 'a larger amount is rejected too (exact payouts only)');
      ok(/older than the withdrawal/.test(st(ev({ time: Math.floor((Date.now() - 3600000) / 1000) })).reason), 'a transaction from before the request is rejected');
      eq([st(ev({ block: 1000 })).state, st(ev({ block: 1000 })).reason], ['pending', 'Waiting for confirmations (11 of 12).'], 'too few confirmations waits');
      ok(st(ev({ removed: true })).state === 'rejected', 'a removed (re-orged) log does not count');
      eq(st(ev({ extraLog: { ...ev().receipt.logs[0] } })).state, 'rejected', 'two transfers adding up to more than the payout are rejected');
      ok(/PAYOUT_FROM_ADDRESS/.test(st(ev(), { from: '0x' + '44'.repeat(20) }).reason), 'a transfer that does not come from the payout wallet is rejected');
      ok(/sender cannot be checked/.test(st(ev(), { from: '' }).reason) && st(ev(), { from: '' }).state === 'error', 'without PAYOUT_FROM_ADDRESS nothing is ever verified');
      eq(st(ev({ block: 1010, latest: 1020 })).state, 'pending', '11 confirmations wait');
      eq(st(ev({ block: 1010, latest: 1020 }), { minConf: 3 }).state, 'pending', 'asking for fewer than 12 confirmations still waits for 12');
      eq(st(ev({ chainId: '0x5' })).state, 'error', 'a node that is not mainnet is a setup error, never a verification');
      eq(st({ chainId: '0x1', receipt: null }).state, 'pending', 'a transaction not on the chain yet waits');
      eq(st({ ...ev(), receipt: { ...ev().receipt, transactionHash: '0x' + 'cd'.repeat(32) } }).state, 'error', 'an answer for another transaction is an error');

      // The whole flow through the payout job, against the local node.
      ok(usdtCheck.ready(), 'ETH_RPC_URL and PAYOUT_FROM_ADDRESS set: on-chain checking on');
      node.latest = 1000;
      const w3r = cash.requestWithdrawal(db, U(db, ALPHA), 2000, { req: REQ, requestKey: 'wk_4', nowMs: Date.now() + 4 * DAY });
      ok(w3r.ok, 'third withdrawal: ' + (w3r.error || 'ok'));
      const w3 = w3r.withdrawal;
      ok(cash.startManualPayout(db, U(db, OWNER), w3.id).ok, 'started');
      await job();
      const record = (h) => cash.confirmManualPayout(db, U(db, OWNER), w3.id, { txHash: h, amountUsdt: '17.00', networkFee: '0.90' });
      const H = () => '0x' + crypto.randomBytes(32).toString('hex');
      const state = () => [w3.status, w3.manualPayout.verification?.state, w3.payoutRef, paidEntries(w3.id).length];
      const h1 = H();
      const r1 = record(h1);
      ok(r1.ok && r1.pending && !r1.completed, 'with ETH_RPC_URL the hash is only a claim: no checklist, nothing paid yet');
      eq(state(), ['processing', 'pending', undefined, 0], 'still sending; no payout reference, no journal entry');
      eq(await job(), 0, 'job: the transaction is not on the chain yet');
      ok(/not on the chain yet/.test(w3.manualPayout.verification.reason) && w3.manualPayout.claim.txHash === h1, 'waits, claim kept');
      const rejectedWith = async (opts, re, what) => {
        const h = H(); node.addTx(h, { to: ADDR, cents: 1700, block: 970 + (w3.manualPayout.rejectedClaims || []).length, ...opts });
        ok(record(h).pending, what + ': recorded as a claim');
        await job();
        ok(w3.manualPayout.verification.state === 'rejected' && re.test(w3.manualPayout.verification.reason) && !w3.manualPayout.claim, what + ' → rejected (' + w3.manualPayout.verification.reason + ')');
        eq([w3.status, w3.payoutRef, paidEntries(w3.id).length], ['processing', undefined, 0], what + ': nothing paid');
      };
      await rejectedWith({ cents: 1600 }, /sent 16.00 USDT; the payout is 17.00/, 'wrong amount');
      await rejectedWith({ status: '0x0' }, /failed on the chain/, 'failed transaction');
      await rejectedWith({ token: '0x' + '22'.repeat(20) }, /another token/, 'wrong token');
      await rejectedWith({ to: '0x' + '33'.repeat(20) }, /another address/, 'wrong recipient');
      await rejectedWith({ time: Math.floor(Date.parse(w3.createdAt) / 1000) - 3600 }, /older than the withdrawal/, 'old transaction');
      eq(w3.manualPayout.rejectedClaims.length, 5, 'every rejected transaction is kept on the withdrawal');
      ok((db.notifications || []).some((n) => n.userId === OWNER.id && /did not check out/.test(n.title || '')), 'the owner is alerted');
      const good = H();
      node.addTx(good, { to: ADDR, cents: 1700, block: 995 });
      ok(record(good).pending, 'the right transaction is recorded');
      await job();
      eq([...state(), w3.manualPayout.verification.reason], ['processing', 'pending', undefined, 0, 'Waiting for confirmations (6 of 12).'], 'waits for 12 confirmations');
      node.chainId = '0x5';
      await job();
      eq([w3.manualPayout.verification.state, w3.status, w3.manualPayout.claim?.txHash], ['error', 'processing', good], 'a node on another chain never verifies; the claim stays');
      node.chainId = '0x1';
      // Finding: the hash must reach the journal entry, and a failed write must leave nothing behind.
      {
        const copy = structuredClone(db), wc = copy.finance.withdrawals.find((x) => x.id === w3.id), real = journal.post;
        journal.post = () => { throw new Error('journal write failed'); };
        let threw = false;
        try { cash.applyManualCheck(copy, w3.id, good, { state: 'verified', reason: 'ok', detail: {} }); } catch { threw = true; }
        journal.post = real;
        ok(threw && wc.payoutRef === undefined && wc.manualPayout.claim?.txHash === good && wc.manualPayout.txHash === undefined, 'a failed journal write stores no payout reference and keeps the claim (the request queue then drops the rest)');
      }
      node.latest = 1010;
      eq(await job(), 1, 'job: verified');
      eq([w3.status, w3.payoutRef, w3.manualPayout.txHash, w3.manualPayout.verification.state, w3.manualPayout.verification.confirmations, w3.actualFeeCents], ['completed', good, good, 'verified_onchain', 16, 90], 'paid only now, with the on-chain evidence');
      eq(paidEntries(w3.id).map((e) => [e.refs.payoutRef, e.refs.verification]), [[good, 'verified_onchain']], 'the journal entry carries the verified hash');
      eq(await job(), 0, 'nothing left to check');
      ok(/completed, not processing/.test(cash.confirmManualPayout(db, U(db, OWNER), w3.id, { txHash: good, amountUsdt: '17', networkFee: '1' }).error || ''), 'a verified payout cannot be recorded again');
      const a6 = (db.auditLog || []).filter((e) => e.targetId === w3.id && /^withdrawal_manual_/.test(e.action)).map((e) => e.action);
      eq([a6.filter((x) => x === 'withdrawal_manual_claim_rejected').length, a6.includes('withdrawal_manual_verified'), a6.includes('withdrawal_manual_claim_replaced')], [5, true, true], 'claims, rejections and the verification are audited');
      eq(journal.balance(db, 'payout:in_flight'), 0, 'nothing left in flight');

      // "Not sent" after USDT really went out: never refunded.
      await new Promise((r) => setTimeout(r, 1100)); // earlier transfers are from before this request
      const w4r = cash.requestWithdrawal(db, U(db, ALPHA), 2000, { req: REQ, requestKey: 'wk_5', nowMs: Date.now() + 6 * DAY });
      ok(w4r.ok, 'fourth withdrawal: ' + (w4r.error || 'ok'));
      const w4 = w4r.withdrawal, before4 = cash.cashBalances(db, ALPHA.id).available;
      ok(cash.startManualPayout(db, U(db, OWNER), w4.id).ok, 'started');
      await job();
      const short = H();
      node.latest = 1100;
      node.addTx(short, { to: ADDR, cents: 1600, block: 1090 });
      ok(cash.confirmManualPayout(db, U(db, OWNER), w4.id, { txHash: short, amountUsdt: '17.00', networkFee: '1' }).pending, 'the owner records a transfer that was 16.00 USDT, not 17.00');
      await job();
      ok(w4.manualPayout.verification.state === 'rejected', 'rejected: wrong amount');
      ok(cash.failManualPayout(db, U(db, OWNER), w4.id, 'Thought nothing went out, refund please').pending, '"not sent" recorded');
      await job();
      const ns4 = w4.manualPayout.notSent;
      ok(ns4.state === 'blocked' && ns4.found.some((f) => f.txHash === short && f.from === PAYOUT_WALLET) && /Record that transaction instead/.test(ns4.reason), 'stopped: USDT already went from the payout wallet to the player (' + ns4.reason + ')');
      eq([w4.status, cash.cashBalances(db, ALPHA.id).available, failedEntries(w4.id).length], ['processing', before4, 0], 'no refund: the money stays in flight');
      ok((db.notifications || []).some((n) => n.userId === OWNER.id && /refund was stopped/.test(n.title || '')), 'the owner is alerted');
      await job();
      eq([ns4.state, failedEntries(w4.id).length], ['blocked', 0], 'it stays stopped on every run');
      // Recording a transaction withdraws a "not sent" request that was not refunded.
      const later = H();
      ok(cash.confirmManualPayout(db, U(db, OWNER), w4.id, { txHash: later, amountUsdt: '17.00', networkFee: '1' }).pending && !w4.manualPayout.notSent, 'recording a transaction withdraws the "not sent" request');
      ok((db.auditLog || []).some((e) => e.targetId === w4.id && e.action === 'withdrawal_manual_not_sent_blocked'), 'the stopped refund is audited');
      // The exact payout amount from any sender also stops a refund (someone may have paid from another wallet).
      {
        const other = '0x' + '77'.repeat(20), addr = '0x' + 'ab'.repeat(20), since = Date.now() - 1000;
        node.addTx(H(), { to: addr, cents: 2500, block: 1095, from: other });
        const ask = (payoutCents, sinceMs) => usdtCheck.notSentEvidence({ address: addr, payoutCents, sinceMs, requestedAtMs: sinceMs, cancelTxHash: null, requiredNonce: 0, nowMs: Date.now() });
        const r = await ask(2500, since);
        ok(r.state === 'sent' && r.found[0].from === other, 'exactly the payout from another wallet: refund stopped');
        eq((await ask(2400, since)).state, 'unproven', 'a different amount from another wallet (the player\'s own money) does not stop it');
        eq((await ask(2500, Date.now() + 60000)).state, 'unproven', 'a transfer from before the request does not stop it');
      }
      delete process.env.PF_TEST_NOT_SENT_WAIT_MS;
      eq(journal.balance(db, 'payout:in_flight'), -w4.amountCents, 'only the stopped payout is still in flight (held, not refunded)');
      node.server.close();
      for (const k of ['ETH_RPC_URL', 'PAYOUT_FROM_ADDRESS']) delete process.env[k];
    }
    books(db, 'A5/A6');

    // ---------------- A7. "Not sent" safety: payout attempts, wallet nonces, cancellation proof ----------------
    // An Ethereum node can never prove that nothing was broadcast. Each case starts from the same
    // point (base7), with its own node(s): the payout wallet's next nonce is 40.
    {
      const rnd = () => '0x' + crypto.randomBytes(32).toString('hex');
      const OTHER = '0x' + '77'.repeat(20);
      let seq = 0;
      const open7 = async ({ twoNodes = false } = {}) => {
        const d = structuredClone(base7);
        const nodes = [ethNode(), ...(twoNodes ? [ethNode()] : [])];
        process.env.ETH_RPC_URL = await nodes[0].listen(); process.env.PAYOUT_FROM_ADDRESS = PAYOUT_WALLET;
        if (nodes[1]) process.env.ETH_RPC_URL_2 = await nodes[1].listen(); else delete process.env.ETH_RPC_URL_2;
        const c = { d, nodes, n1: nodes[0], n2: nodes[1], clock: Date.now() };
        for (const n of nodes) { n.latest = 5000; n.minedNonce = 40; n.pendingNonce = 40; n.headTime = Math.floor(c.clock / 1000); }
        const r = cash.requestWithdrawal(d, U(d, ALPHA), 2000, { req: REQ, requestKey: 'wk_a7_' + (++seq), nowMs: Date.now() + 2 * DAY });
        assert.ok(r.ok, r.error);
        c.w = r.withdrawal;
        assert.ok(cash.startManualPayout(d, U(d, OWNER), c.w.id).ok);
        c.job = () => cash.verifyManualPayouts(() => d, () => {}, { nowMs: c.clock });
        // Time passes on every node: 5 blocks a minute by default.
        c.advance = (minutes, blocks = Math.round(minutes * 5)) => { c.clock += minutes * 60000; for (const n of nodes) { n.latest += blocks; n.headTime = Math.floor(c.clock / 1000); } };
        c.now = () => Math.floor(c.clock / 1000);
        // Mines a transaction in a new block on the given nodes (all by default).
        c.mine = (hash, opts, on = nodes) => on.forEach((n) => { n.latest += 1; n.addTx(hash, { block: n.latest, time: c.now(), ...opts }); });
        c.ns = () => c.w.manualPayout.notSent || {};
        c.balance = () => cash.cashBalances(d, ALPHA.id).available;
        c.refunds = () => journal.journal(d).filter((e) => e.kind === 'payout_failed' && e.refs.withdrawalId === c.w.id).length;
        c.notSent = (cancelTxHash) => cash.failManualPayout(d, U(d, OWNER), c.w.id, 'Nothing went out from the payout wallet', { cancelTxHash });
        c.record = (txHash, nonce) => cash.confirmManualPayout(d, U(d, OWNER), c.w.id, { txHash, amountUsdt: '17.00', networkFee: '0.80', nonce });
        c.held = (what) => eq([c.w.status, c.refunds(), c.balance()], ['processing', 0, 3200], what + ': no refund, the money stays held');
        c.close = () => { nodes.forEach((n) => n.server.close()); delete process.env.ETH_RPC_URL_2; };
        return c;
      };

      // 1. "Not found" is never enough, and a transfer that appears after the 30-minute window.
      {
        const c = await open7();
        await c.job();
        eq(c.w.manualPayout.startNonce, 40, 'the payout wallet\'s next nonce is recorded when the payout starts');
        const r = c.notSent();
        ok(r.ok && r.needsCancellation, '"Not sent" without a cancellation is recorded and asks for one');
        for (let m = 0; m < 6; m++) { c.advance(10); await c.job(); }
        ok(c.ns().state === 'needs_proof' && /"not found" alone/.test(c.ns().reason), 'one hour of "not found" on Ethereum proves nothing (' + c.ns().reason + ')');
        c.held('not found for an hour');
        eq(cash.requiredCancelNonce(c.w), 40, 'a cancellation must use nonce 40 or higher');
        // The payout had been signed and broadcast privately; it is mined an hour after the request.
        const late = rnd();
        c.mine(late, { to: ADDR, cents: 1700, nonce: 40 });
        c.advance(1); await c.job();
        eq([c.ns().state, c.ns().found?.[0]?.txHash], ['blocked', late], 'the transfer appears an hour later: the request is stopped');
        ok((c.d.notifications || []).some((n) => n.userId === OWNER.id && /refund was stopped/.test(n.title || '')), 'the owner is alerted');
        c.held('a transfer after the 30-minute window');
        const keep = c.n1.txs.get(late.toLowerCase());
        c.n1.txs.delete(late.toLowerCase());
        c.advance(1); await c.job();
        eq(c.ns().state, 'blocked', 'it stays stopped even if the node no longer shows the transfer (re-org or a node that lost it)');
        c.n1.txs.set(late.toLowerCase(), keep);
        ok(c.record(late, '40').pending && !c.w.manualPayout.notSent, 'the owner records the transaction that went out');
        c.advance(3); await c.job();
        eq([c.w.status, c.w.payoutRef, c.refunds()], ['completed', late, 0], 'verified: paid once, never refunded');
        c.close();
      }

      // 2. A valid cancellation, and what does not count as one.
      {
        const c = await open7();
        await c.job();
        ok(c.notSent().ok, '"not sent"');
        c.advance(1); await c.job();
        const wrong = rnd();
        c.mine(wrong, { cancel: true, from: OTHER, nonce: 40 });
        ok(c.notSent(wrong).ok, 'a cancellation from another wallet is recorded');
        c.advance(5); await c.job();
        ok(c.ns().state === 'needs_proof' && /does not come from the payout wallet/.test(c.ns().reason), 'a cancellation from another wallet proves nothing');
        const early = rnd();
        c.n1.addTx(early, { cancel: true, nonce: 39, block: 4990, time: Math.floor(Date.parse(c.w.createdAt) / 1000) - 600 });
        ok(c.notSent(early).ok, 'an older wallet transaction is recorded as the cancellation');
        c.advance(1); await c.job();
        ok(c.ns().state === 'needs_proof' && /mined before the "not sent" request/.test(c.ns().reason), 'a transaction mined before the request proves nothing');
        const hidden = rnd();
        ok(c.notSent(hidden).ok, 'a cancellation the node has never seen');
        c.advance(1); await c.job();
        ok(c.ns().state === 'needs_proof' && /does not know/.test(c.ns().reason), 'an unknown cancellation proves nothing');
        const cancel = rnd();
        c.n1.addTx(cancel, { cancel: true, nonce: 40, block: null });
        ok(c.notSent(cancel).ok, 'the real cancellation (nonce 40) is recorded');
        c.advance(1); await c.job();
        ok(c.ns().state === 'waiting' && /not mined yet/.test(c.ns().reason), 'not mined yet: waiting');
        c.n1.latest += 1; c.n1.mineTx(cancel, c.n1.latest, c.now());
        c.advance(2, 10); await c.job();
        ok(c.ns().state === 'waiting' && /11 so far/.test(c.ns().reason), 'mined with 11 confirmations: waiting');
        c.held('11 confirmations');
        c.advance(0.2, 1); await c.job();
        eq([c.ns().state, c.ns().provenNonce], ['waiting', 40], '12 confirmations: proven once, checked again 5 minutes later');
        c.advance(5); await c.job();
        ok(c.ns().state === 'waiting' && /30 minutes/.test(c.ns().reason), 'the same proof 5 minutes later, but less than 30 minutes after the request: waiting');
        c.held('before 30 minutes');
        c.advance(15); await c.job();
        eq([c.ns().state, c.w.status, c.refunds(), c.balance()], ['refunded', 'failed', 1, 5200], 'refunded: the same final cancellation twice, 30 minutes after the request');
        const a = (c.d.auditLog || []).find((e) => e.targetId === c.w.id && e.action === 'withdrawal_manual_not_sent');
        eq([a?.after.cancelTxHash, a?.after.cancelNonce], [cancel, 40], 'the refund is audited with the cancellation and its nonce');
        eq(await c.job(), 0, 'nothing left to check');
        c.close();
      }

      // 3. A delayed transaction (fee too low) and a cancellation whose nonce is too low.
      {
        const c = await open7();
        await c.job();
        const slow = rnd();
        c.n1.addTx(slow, { to: ADDR, cents: 1700, nonce: 40, block: null });
        ok(c.record(slow, '40').pending, 'the owner records the payout; it is stuck in the mempool');
        for (let i = 0; i < 6; i++) { c.advance(30); await c.job(); }
        eq([c.w.manualPayout.claim?.txHash, c.w.manualPayout.verification.state, c.w.status], [slow, 'pending', 'processing'], 'three hours later the delayed transaction is still being checked, never rejected while nonce 40 is free');
        eq(c.w.manualPayout.attempts.map((x) => [x.nonce, x.status]), [[40, 'recorded']], 'the attempt and its nonce are stored');
        ok(/being checked/.test(c.notSent().error || ''), '"Not sent" is refused while it is being checked');
        c.n1.latest += 1; c.n1.mineTx(slow, c.n1.latest, c.now());
        c.advance(3); await c.job();
        eq([c.w.status, c.w.payoutRef, c.refunds()], ['completed', slow, 0], 'mined three hours late: verified and paid once');
        c.close();
      }
      {
        const c = await open7();
        await c.job();
        // Two transactions wait in the mempool: another payout (nonce 40) and this one (nonce 41).
        const otherPayout = rnd(), stuck = rnd();
        c.n1.addTx(otherPayout, { to: OTHER, cents: 500, nonce: 40, block: null });
        c.n1.addTx(stuck, { to: ADDR, cents: 1700, nonce: 41, block: null });
        ok(c.notSent().ok, 'the owner thinks nothing was sent and records "not sent"');
        c.advance(1); await c.job();
        eq([c.ns().pendingSeen, cash.requiredCancelNonce(c.w)], [42, 41], 'the pending nonces are recorded: a cancellation must use nonce 41 or higher');
        const low = rnd();
        c.n1.dropTx(otherPayout);
        c.mine(low, { cancel: true, nonce: 40 });
        ok(c.notSent(low).ok, 'a cancellation with nonce 40 is recorded');
        c.advance(5); await c.job();
        ok(c.ns().state === 'needs_proof' && /must use nonce 41 or higher/.test(c.ns().reason), 'nonce 40 does not cover nonce 41: held (' + c.ns().reason + ')');
        c.advance(24 * 60, 7200); await c.job();
        eq(c.ns().state, 'needs_proof', 'a day later it is still held');
        c.held('a delayed transaction still pending');
        c.n1.latest += 1; c.n1.mineTx(stuck, c.n1.latest, c.now());
        c.advance(1); await c.job();
        eq([c.ns().state, c.ns().found?.[0]?.txHash], ['blocked', stuck], 'the delayed payout is mined a day later: stopped, never refunded');
        c.held('the delayed payout was mined');
        c.close();
      }

      // 4. Nonce replacement: the owner speeds the payout up in the wallet (same nonce, new hash).
      {
        const c = await open7();
        await c.job();
        const first = rnd(), faster = rnd();
        c.n1.addTx(first, { to: ADDR, cents: 1700, nonce: 40, block: null });
        ok(c.record(first, '41').pending, 'recorded with the wrong nonce');
        c.advance(1); await c.job();
        ok(c.w.manualPayout.verification.state === 'rejected' && /uses nonce 40, not the nonce 41/.test(c.w.manualPayout.verification.reason), 'a recorded nonce that does not match the transaction is rejected');
        ok(c.record(first, '40').pending, 'recorded again with nonce 40');
        c.advance(1); await c.job();
        eq(c.w.manualPayout.attempts.map((x) => [x.nonce, x.status]), [[40, 'recorded']], 'the node confirms the attempt\'s nonce');
        c.n1.dropTx(first);
        c.mine(faster, { to: ADDR, cents: 1700, nonce: 40 });
        c.advance(1); await c.job();
        eq([c.w.manualPayout.claim?.txHash, c.w.status], [first, 'processing'], 'until the replacement is final, the first claim is kept');
        c.advance(3); await c.job();
        ok(c.w.manualPayout.verification.state === 'rejected' && /Nonce 40 was used by another transaction/.test(c.w.manualPayout.verification.reason) && !c.w.manualPayout.claim, 'once nonce 40 is final with another transaction, the first claim is rejected as replaced');
        c.held('replaced claim');
        ok(c.notSent().ok, '"not sent" recorded');
        c.advance(1); await c.job();
        eq([c.ns().state, c.ns().found?.[0]?.txHash], ['blocked', faster], '"Not sent" is stopped by the replacement that paid the player');
        c.held('the replacement paid the player');
        ok(c.record(faster, '40').pending, 'the owner records the replacement');
        c.advance(1); await c.job();
        eq([c.w.status, c.w.payoutRef, c.refunds()], ['completed', faster, 0], 'verified: paid once');
        eq(c.w.manualPayout.attempts.map((x) => [x.txHash, x.nonce, x.status]), [[first, 40, 'replaced'], [faster, 40, 'paid']], 'both attempts are kept with their nonces');
        c.close();
      }

      // 5. The owner cancels a stuck payout in the wallet (0 ETH to itself, same nonce).
      {
        const c = await open7();
        await c.job();
        const stuck = rnd(), cancelInWallet = rnd();
        c.n1.addTx(stuck, { to: ADDR, cents: 1700, nonce: 40, block: null });
        ok(c.record(stuck, '40').pending, 'the payout is recorded and stuck');
        c.advance(1); await c.job();
        c.n1.dropTx(stuck);
        // Mined before the "not sent" request below (block time in real time, as the request is).
        c.mine(cancelInWallet, { cancel: true, nonce: 40, time: Math.floor(Date.now() / 1000) - 1 });
        c.advance(4); await c.job();
        ok(/replaced or dropped/.test(c.w.manualPayout.verification.reason || ''), 'the stuck payout is rejected once nonce 40 is final');
        ok(c.notSent(cancelInWallet).ok, '"not sent" with the wallet\'s cancellation');
        c.advance(1); await c.job();
        ok(c.ns().state === 'needs_proof' && /mined before the "not sent" request/.test(c.ns().reason), 'a cancellation mined before the request is not accepted (a payout could have been signed after it): ' + c.ns().reason);
        eq(cash.requiredCancelNonce(c.w), 40, 'the next cancellation must use nonce 40 or higher');
        const cancel2 = rnd();
        c.mine(cancel2, { cancel: true, nonce: 41 });
        ok(c.notSent(cancel2).ok, 'a new cancellation (nonce 41) after the request');
        for (let i = 0; i < 8; i++) { c.advance(5); await c.job(); }
        eq([c.ns().state, c.w.status, c.refunds(), c.balance()], ['refunded', 'failed', 1, 5200], 'refunded once the new cancellation is proven');
        c.close();
      }

      // 6. Ethereum nodes that disagree (ETH_RPC_URL and ETH_RPC_URL_2).
      {
        const c = await open7({ twoNodes: true });
        eq(usdtCheck.nodeUrls().length, 2, 'two nodes configured');
        await c.job();
        ok(c.notSent().ok, '"not sent"');
        c.advance(1); await c.job();
        const cancel = rnd();
        c.mine(cancel, { cancel: true, nonce: 40 }, [c.n1]);
        c.n2.latest += 1;
        ok(c.notSent(cancel).ok, 'cancellation recorded');
        for (let i = 0; i < 8; i++) { c.advance(5); await c.job(); }
        ok(c.ns().state === 'needs_proof' && /disagree/.test(c.ns().reason), 'node 1 proves the cancellation, node 2 does not know it: held (' + c.ns().reason + ')');
        c.held('the nodes disagree');
        // Node 2 has it in another block (a fork).
        c.n2.blockHashSalt = 'fork';
        c.n2.addTx(cancel, { cancel: true, nonce: 40, block: c.n1.txs.get(cancel.toLowerCase()).receipt.blockNumber, time: c.n1.txs.get(cancel.toLowerCase()).time });
        c.advance(5); await c.job();
        ok(c.ns().state === 'error' && /disagree/.test(c.ns().reason), 'the nodes see the cancellation in different blocks: held');
        c.n2.blockHashSalt = '';
        c.n2.addTx(cancel, { cancel: true, nonce: 40, block: c.n1.txs.get(cancel.toLowerCase()).receipt.blockNumber, time: c.n1.txs.get(cancel.toLowerCase()).time });
        c.n2.chainId = '0x5';
        c.advance(5); await c.job();
        ok(c.ns().state === 'error' && /not on mainnet/.test(c.ns().reason), 'a node on another chain: held');
        c.n2.chainId = '0x1';
        c.advance(5); c.n2.headTime -= 600; await c.job();
        ok(c.ns().state === 'error' && /behind/.test(c.ns().reason), 'a node that is behind: held');
        c.n2.down = true;
        c.advance(5); await c.job();
        ok(c.ns().state === 'error' && /Could not check Ethereum/.test(c.ns().reason) && !/127\.0\.0\.1/.test(c.ns().reason), 'a node that does not answer: held (its URL is never shown)');
        c.held('one node fails');
        c.n2.down = false;
        c.advance(5); await c.job();
        eq(c.ns().state, 'waiting', 'both nodes agree: proven once');
        c.advance(5); await c.job();
        eq([c.ns().state, c.refunds(), c.balance()], ['refunded', 1, 5200], 'both nodes agree again 5 minutes later: refunded');
        c.close();
      }

      // 7. A transfer seen by only one node between the two checks stops the refund.
      {
        const c = await open7({ twoNodes: true });
        await c.job();
        ok(c.notSent().ok, '"not sent"');
        c.advance(1); await c.job();
        const cancel = rnd();
        c.mine(cancel, { cancel: true, nonce: 40 });
        ok(c.notSent(cancel).ok, 'cancellation recorded');
        c.advance(3); await c.job();
        eq([c.ns().state, c.ns().provenNonce], ['waiting', 40], 'proven once on both nodes');
        c.mine(rnd(), { to: ADDR, cents: 1700, from: OTHER }, [c.n2]);
        c.advance(30); await c.job();
        eq(c.ns().state, 'blocked', 'node 2 sees exactly the payout amount arrive from another wallet: stopped');
        c.held('a transfer seen by one node');
        c.close();
      }

      // 8. No provable cancellation: the money stays held. There is no owner release.
      {
        const c = await open7();
        await c.job();
        ok(c.notSent().ok, '"not sent"');
        for (let d = 0; d < 3; d++) { c.advance(24 * 60, 7200); await c.job(); }
        eq(c.ns().state, 'needs_proof', 'three days later it is still held: no proven cancellation');
        c.held('three days without a proven cancellation');
        eq([cash.releaseNotSent, cash.RELEASE_SENTENCE], [undefined, undefined], 'there is no owner release that returns money without proof');
        c.close();
      }

      // 9. One payout at a time, the nonce stored before sending, and a second node that fails closed.
      {
        const c = await open7({ twoNodes: true });
        ok(/still being prepared/.test(c.record('0x' + 'cd'.repeat(32), '40').error || ''), 'nothing can be recorded while the payout is being prepared');
        const other = { ...structuredClone(c.w), id: 'wdr_' + 'e'.repeat(16), status: 'approved', statusHistory: [] };
        delete other.manualPayout;
        c.d.finance.withdrawals.push(other);
        ok(/Another manual payout/.test(cash.startManualPayout(c.d, U(c.d, OWNER), other.id).error || '') && other.status === 'approved', 'a second manual payout cannot start while one is unresolved (they share the payout wallet)');
        c.d.finance.withdrawals.splice(c.d.finance.withdrawals.indexOf(other), 1);
        c.n2.down = true;
        await c.job();
        ok(c.w.manualPayout.phase === 'preparing' && /every Ethereum node/.test(c.w.manualPayout.prepareProblem || ''), 'the second node does not answer: not prepared (fail closed)');
        c.n2.down = false;
        c.n2.minedNonce = 41; c.n2.pendingNonce = 41;
        await c.job();
        ok(c.w.manualPayout.phase === 'preparing' && /disagree/.test(c.w.manualPayout.prepareProblem || ''), 'the nodes disagree about the wallet\'s nonce: not prepared');
        c.n2.minedNonce = 40; c.n2.pendingNonce = 40;
        await c.job();
        eq([c.w.manualPayout.phase, c.w.manualPayout.startNonce], ['send', 40], 'both nodes agree: nonce 40 is stored, and only now may the owner send');
        const pay = rnd();
        c.advance(1);
        c.mine(pay, { to: ADDR, cents: 1700, nonce: 40 });
        ok(c.record(pay, '40').pending, 'the payout is recorded');
        c.advance(3);
        c.n2.down = true; await c.job();
        eq([c.w.status, c.w.payoutRef], ['processing', undefined], 'with the second node down it is never marked paid on one node\'s word');
        c.n2.down = false; await c.job();
        eq([c.w.status, c.w.payoutRef], ['completed', pay], 'both nodes verify it: paid once');
        const saved = process.env.ETH_RPC_URL_2;
        process.env.ETH_RPC_URL_2 = 'http://203.0.113.5:8545/';
        ok(!usdtCheck.ready() && /ETH_RPC_URL_2/.test(usdtCheck.setupProblem()) && !cash.PAYOUTS.manual_usdt.enabled() && usdtCheck.nodeUrls().length === 0, 'an unusable ETH_RPC_URL_2 switches manual payouts off instead of being ignored');
        process.env.ETH_RPC_URL_2 = process.env.ETH_RPC_URL;
        ok(!usdtCheck.ready() && /same node/.test(usdtCheck.setupProblem()), 'ETH_RPC_URL_2 equal to ETH_RPC_URL is refused');
        process.env.ETH_RPC_URL_2 = saved;
        ok(usdtCheck.ready() && usdtCheck.nodeUrls().length === 2, 'both valid: on, with two nodes');
        c.close();
      }

      // 10. The cancellation procedure is checked in full, and the address is watched after a refund.
      {
        const c = await open7();
        await c.job();
        ok(c.notSent().ok, '"not sent"');
        c.advance(1); await c.job();
        const bad = async (opts, re, what) => {
          const h = rnd();
          c.mine(h, { cancel: true, ...opts });
          ok(c.notSent(h).ok, what + ': recorded');
          c.advance(3); await c.job();
          ok(c.ns().state === 'needs_proof' && re.test(c.ns().reason || ''), what + ' → held (' + c.ns().reason + ')');
          c.held(what);
        };
        await bad({ cancelTo: OTHER, nonce: null }, /not sent to the payout wallet itself/, 'a cancellation sent to another address');
        await bad({ value: '0x1', nonce: null }, /moves ETH/, 'a cancellation that moves ETH');
        await bad({ input: '0xdeadbeef', nonce: null }, /carries data/, 'a cancellation with data (a contract call)');
        await bad({ status: '0x0', nonce: null }, /failed on the chain/, 'a failed cancellation');
        const cancel = rnd();
        c.mine(cancel, { cancel: true, nonce: 40 });
        ok(c.notSent(cancel).ok, 'the right cancellation');
        for (let i = 0; i < 8; i++) { c.advance(5); await c.job(); }
        eq([c.ns().state, c.refunds(), c.balance()], ['refunded', 1, 5200], 'refunded with the right cancellation');
        // After the refund the player's address is watched for 30 days.
        c.mine(rnd(), { to: ADDR, cents: 1700, from: OTHER });
        c.advance(1); await c.job();
        ok(!c.w.manualPayout.lateTransfer && !payments.onHold(c.d, ALPHA.id), 'USDT from someone else\'s wallet is not a late payout');
        const late = rnd();
        c.mine(late, { to: ADDR, cents: 1700, nonce: 41 });
        c.advance(1); await c.job();
        ok((c.w.manualPayout.lateTransfer?.found || []).some((f) => f.txHash === late), 'a payout signed with a higher nonce and mined after the refund is detected');
        ok(payments.onHold(c.d, ALPHA.id) && /payment hold/.test(cash.withdrawalProblem(c.d, U(c.d, ALPHA), 2000, { req: REQ, nowMs: Date.now() + 9 * DAY }) || ''), 'the player gets a payment hold: the refunded money cannot be withdrawn again');
        ok((c.d.notifications || []).some((n) => n.userId === OWNER.id && /after a "not sent" refund/.test(n.title || '')) && (c.d.auditLog || []).some((e) => e.targetId === c.w.id && e.action === 'withdrawal_manual_late_transfer_after_refund'), 'the owners are alerted and it is audited');
        c.advance(1); await c.job();
        eq(c.d.finance.holds.filter((h) => h.userId === ALPHA.id && !h.releasedAt).length, 1, 'one hold, not one per check');
        books(c.d, 'A7');
        c.close();
      }
      for (const k of ['ETH_RPC_URL', 'PAYOUT_FROM_ADDRESS']) delete process.env[k];
    }
    delete process.env.PAYOUTS_MANUAL_USDT;
  }

  console.log('Part A passed (' + checks + ' checks)');
  await partB();
  console.log('TokenBlox launch checks passed (' + checks + ' checks)');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });

// ======================================================================= Part B (HTTP)
async function partB() {
  const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-launch-'));
  const PORT = 5800 + Math.floor(Math.random() * 900);
  const TESTPAY = 'launch-testpay-' + crypto.randomBytes(8).toString('hex');
  let child = null;
  const cleanup = () => { if (child && !child.killed) child.kill('SIGKILL'); try { fs.unlinkSync(path.join(SANDBOX, 'node_modules')); } catch {} try { fs.rmSync(SANDBOX, { recursive: true, force: true }); } catch {} };
  process.on('exit', cleanup);
  for (const item of ['server.js', 'package.json', 'lib', 'public']) fs.cpSync(path.join(APP, item), path.join(SANDBOX, item), { recursive: true });
  fs.mkdirSync(path.join(SANDBOX, 'data'), { recursive: true });
  fs.symlinkSync(path.join(APP, 'node_modules'), path.join(SANDBOX, 'node_modules'), 'junction');
  const lib = (name) => require(path.join(SANDBOX, 'lib', name));
  const sstore = lib('store.js');
  const dbFile = path.resolve(sstore.DB_FILE);
  ok(dbFile.startsWith(SANDBOX + path.sep), 'the server writes only inside its sandbox');

  // Local stand-in for api.nowpayments.io, reached over HTTP by the server (NOWPAYMENTS_API_BASE).
  const api = npApi();
  const apiServer = http.createServer((req, res) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { const [status, body] = api.answer(req.method, new URL(req.url, 'http://x'), b ? JSON.parse(b) : null, req.headers); res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); }); });
  await new Promise((r) => apiServer.listen(0, '127.0.0.1', r));
  // Local Ethereum node: the owner's USDT payout is verified on it before it counts as paid.
  const node = ethNode();
  const ETH_RPC = await node.listen();
  // It also carries NOWPayments' payouts to TokenBlox's wallet (the settlement proof).
  chain = node;

  const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();
  const db = sstore.defaultDb();
  const P = (n, username, extra = {}) => ({ ...person(n, username, extra), discordUsername: username.toLowerCase(), platformPreference: 'both', mainRegion: 'EU', acceptableRegions: ['EU'], onboarding: { completedAt: iso(30 * DAY), platform: 'pc', region: 'EU' } });
  const W = { owner: P(1, 'Boss', { isAdmin: true, staffRole: 'owner' }), alpha: P(11, 'Alpha'), bravo: P(12, 'Bravo'), charlie: P(13, 'Charlie'), delta: P(14, 'Delta') };
  db.users.push(...Object.values(W));
  sstore.normalizeDb(db);
  db.teams = [
    { id: 'team_aa000000000001', name: 'Reef Alpha', tag: 'RA', ownerId: W.alpha.id, memberIds: [W.alpha.id, W.bravo.id], createdAt: iso(20 * DAY) },
    { id: 'team_bb000000000002', name: 'Reef Bravo', tag: 'RB', ownerId: W.charlie.id, memberIds: [W.charlie.id, W.delta.id], createdAt: iso(20 * DAY) }
  ];
  db.settings.resultDelaySeconds = 1;
  db.settings.finance = { ...(db.settings.finance || {}), packages: [{ id: 'pkg_50', priceCents: 5699, tokens: 5000, bonusTokens: 0, active: true }, { id: 'pkg_100', priceCents: 11099, tokens: 10000, bonusTokens: 0, active: true }, { id: 'pkg_5', priceCents: 599, tokens: 500, bonusTokens: 0, active: true }] };
  const sessions = {};
  for (const [k, u] of Object.entries(W)) sessions[k] = lib('auth.js').createSession(db, u.id, { ip: '127.0.0.1', userAgent: 'launch-smoke' });
  fs.writeFileSync(dbFile, JSON.stringify(db, null, 2));

  const serverErrors = [];
  const boot = () => {
    child = spawn(process.execPath, ['server.js'], { cwd: SANDBOX, stdio: ['ignore', 'ignore', 'pipe'], env: { PATH: process.env.PATH, NODE_ENV: 'development', PORT: String(PORT), LEDGER_SECRET: process.env.LEDGER_SECRET, PF_QUIET_SECURITY_LOG: '1', PF_TEST_NO_COOLDOWNS: '1', PF_TEST_NP_REESTIMATE_MS: '0', TOKENBLOX_SANDBOX: '1', TESTPAY_WEBHOOK_SECRET: TESTPAY, PAYOUT_TICK_MS: '1000', PUBLIC_URL: 'http://127.0.0.1:' + PORT, NOWPAYMENTS_API_KEY: API_KEY, NOWPAYMENTS_IPN_SECRET: IPN_SECRET, NOWPAYMENTS_PUBLIC: '1', NOWPAYMENTS_API_BASE: 'http://127.0.0.1:' + apiServer.address().port + '/v1', NOWPAYMENTS_USDT_ADDRESS: NP_USDT, NOWPAYMENTS_BTC_ADDRESS: NP_BTC, PAYOUTS_MANUAL_USDT: '1', ETH_RPC_URL: ETH_RPC, PAYOUT_FROM_ADDRESS: PAYOUT_WALLET } });
    child.stderr.on('data', (d) => { const t = String(d); if (/Error|TypeError|ReferenceError/.test(t) && !/^\{"security"/.test(t)) serverErrors.push(t.slice(0, 600)); });
    return waitFor(async () => (await request('GET', '/login')).status === 200, 20000, 'server start');
  };
  const stop = async () => { if (!child) return; const c = child; child = null; await new Promise((r) => { c.once('exit', r); c.kill('SIGTERM'); }); };
  function request(method, pathname, { who = null, form = null, raw = null, headers = {} } = {}) {
    return new Promise((resolve, reject) => {
      const body = form ? new URLSearchParams(form).toString() : raw;
      const req = http.request({ host: '127.0.0.1', port: PORT, method, path: pathname, headers: { ...(who ? { cookie: 'pf_session=' + sessions[who] } : {}), ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}), ...(body ? { 'content-length': Buffer.byteLength(body) } : {}), ...headers } }, (res) => {
        let data = ''; res.setEncoding('utf8'); res.on('data', (c) => { data += c; }); res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location || '', body: data }));
      });
      req.on('error', reject); if (body) req.write(body); req.end();
    });
  }
  const post = (who, p, form = {}) => request('POST', p, { who, form });
  const get = (who, p) => request('GET', p, { who });
  const msgOf = (r) => { try { return decodeURIComponent(new URL(r.location, 'http://x').searchParams.get('msg') || ''); } catch { return ''; } };
  async function waitFor(fn, ms, what) { const end = Date.now() + ms; while (Date.now() < end) { try { if (await fn()) return; } catch {} await new Promise((r) => setTimeout(r, 150)); } throw new Error('timed out waiting for ' + what); }
  const live = () => JSON.parse(fs.readFileSync(dbFile, 'utf8'));
  const sjournal = lib('journal.js'), sfinance = lib('finance.js'), scash = lib('cash.js'), seconomy = lib('economy.js'), spayments = lib('payments.js'), smfa = lib('mfa.js');
  const pools = (d, k) => sfinance.poolBalances(d, W[k].id);
  const cashOf = (d, k) => scash.cashBalances(d, W[k].id);
  const orderIn = (d, id) => d.finance.orders.find((o) => o.id === id);
  const sbooks = (d, where) => eq([...sjournal.verify(d), ...seconomy.backingIssues(d), ...sfinance.poolIssues(d), ...spayments.integrityIssues(d)].map((i) => i.key), [], where + ': books balanced');
  let mfaSecret = null, mfaStep = 0, mfaAt = 0;
  async function ownerCode() {
    if (Date.now() - mfaAt < 8 * 60000) return;
    await waitFor(() => smfa.stepAt() > mfaStep, 35000, 'a new two-step code');
    mfaStep = smfa.stepAt();
    const r = await post('owner', '/admin/finance/mfa/verify', { code: smfa.codeAt(mfaSecret, mfaStep) });
    assert.match(msgOf(r), /Code confirmed/, 'two-step code: ' + msgOf(r));
    mfaAt = Date.now();
  }
  // A NOWPayments checkout from the order page: the server makes the invoice (on a GET) and sends
  // the browser to NOWPayments' page; then NOWPayments confirms (its API + a signed notification).
  async function checkout(who, location) {
    const id = (location.match(/ord_[a-f0-9]{16}/) || [])[0];
    assert.ok(id, 'order page: ' + location);
    // Straight to NOWPayments' page (no TokenBlox page in between); NOWPayments' estimate is taken
    // with the invoice, seconds before (the price a payment is checked against).
    const pay = await get(who, '/wallet/orders/' + id + '/pay');
    eq([pay.status, /^https:\/\/nowpayments\.io\/payment\?iid=\d+$/.test(pay.location)], [303, true], 'the invoice is made and NOWPayments\' page opens at once: ' + pay.status + ' ' + pay.location + ' ' + msgOf(pay));
    const n = orderIn(live(), id).nowpayments;
    ok(n.estimate && Date.now() - Date.parse(n.estimate.at) < 30000, 'NOWPayments\' estimate is taken with the invoice, as the buyer goes to its page');
    // Reopening the waiting payment (Your orders) goes back to the same page and takes the estimate again.
    const again = await get(who, '/wallet/orders/' + id + '/pay');
    eq(again.location, pay.location, 'reopening goes back to the same NOWPayments page');
    const n2 = orderIn(live(), id).nowpayments;
    ok(Array.isArray(n2.estimates) && n2.estimates.length >= 1 && Date.parse(n2.estimates[n2.estimates.length - 1].at) >= Date.parse(n2.estimate.at), 'and takes NOWPayments\' estimate again');
    return id;
  }
  async function npPays(id, opts = {}) {
    const rec = api.pay(orderIn(live(), id), opts);
    if (rec.payout_hash) node.addTx(rec.payout_hash, { to: NP_USDT, cents: Math.round(rec.outcome_amount * 100), from: NP_HOT, block: 980 });
    const note = notification(rec);
    const r = await request('POST', '/api/payments/webhook/nowpayments', { raw: note.raw, headers: note.headers });
    eq(r.status, 200, 'notification accepted: ' + r.body);
    return note;
  }
  const buy = async (who, pkg = 'pkg_50') => {
    const r = await post(who, '/wallet/buy', { packageId: pkg, kind: 'tokens', provider: 'nowpayments:USDT', acceptTerms: '1' });
    eq(r.status, 303, 'buy: ' + msgOf(r));
    return checkout(who, r.location);
  };

  try {
    await boot();
    // Owner two-step codes.
    {
      const r = await post('owner', '/admin/finance/mfa/start', {});
      mfaSecret = (r.body.match(/class="fin-secret"><code>([A-Z2-7 ]+)<\/code>/) || [])[1]?.replace(/ /g, '');
      ok(mfaSecret, 'two-step setup page');
      mfaStep = smfa.stepAt();
      const c = await post('owner', '/admin/finance/mfa/confirm', { code: smfa.codeAt(mfaSecret, mfaStep) });
      assert.match(c.body, /Two-step codes are on/);
      mfaAt = Date.now();
    }
    // The Wallet pop-up offers Crypto to players (public mode, Token sales open in sandbox mode).
    {
      const w = await get('alpha', '/wallet');
      ok(/value="nowpayments:USDT"/.test(w.body) && /value="nowpayments:BTC"/.test(w.body) && !/plisio/i.test(w.body), 'players see BTC and USDT through NOWPayments, and no Plisio');
      ok(!/owner live test/.test(w.body), 'no owner-test wording for players');
    }
    // B1. The owner pays $1,000 of business money in through NOWPayments; it settles.
    {
      await ownerCode();
      const fin = await get('owner', '/admin/finance');
      ok(/name="provider"[^>]*>[\s\S]*?value="nowpayments:USDT"/.test(fin.body), 'Admin → Finance offers a NOWPayments business deposit');
      ok(/api\/payments\/webhook\/nowpayments/.test(fin.body), 'Admin → Finance shows the notification address to give NOWPayments');
      const r = await post('owner', '/admin/finance/capital', { amount: '1000', provider: 'nowpayments:USDT' });
      const id = await checkout('owner', r.location);
      await npPays(id);
      await waitFor(() => Boolean(orderIn(live(), id)?.settledAt), 20000, 'deposit captured and settled');
      const d = live();
      eq(sjournal.balance(d, 'equity:owner_capital'), -100000, '$1,000 owner capital');
      ok(seconomy.position(d).available > 0, 'business funds available');
    }
    // B2. Four players buy 50 Tokens each (instant: business funds cover them). A repeated
    // notification and an underpaid order change nothing.
    const bought = {};
    for (const who of ['alpha', 'bravo', 'charlie', 'delta']) { bought[who] = await buy(who); bought[who + 'Note'] = await npPays(bought[who]); }
    await waitFor(() => ['alpha', 'bravo', 'charlie', 'delta'].every((k) => pools(live(), k).funded === 5000), 20000, 'Tokens credited');
    {
      const again = bought.alphaNote;
      const r = await request('POST', '/api/payments/webhook/nowpayments', { raw: again.raw, headers: again.headers });
      eq(r.status, 200, 'a repeated notification is answered');
      const pid = String(JSON.parse(again.raw).payment_id);
      eq(live().finance.providerNotices.filter((n) => n.paymentId === pid && n.status === 'finished').length, 1, 'and recognised: recorded once');
      const forged = await request('POST', '/api/payments/webhook/nowpayments', { raw: again.raw, headers: { 'content-type': 'application/json', 'x-nowpayments-sig': sigOf(JSON.parse(again.raw), 'forged-secret-0123456789abcdef') } });
      eq(forged.status, 401, 'a forged notification is refused');
      eq((await request('POST', '/api/payments/webhook/plisio?json=true', { raw: '{}', headers: { 'content-type': 'application/json' } })).status, 404, 'Plisio\'s old notification address is gone');
      const under = await buy('delta');
      await npPays(under, { paid: '20.00' });
      await new Promise((r2) => setTimeout(r2, 3000));
      const d = live();
      eq([orderIn(d, under).status, pools(d, 'delta').funded], ['created', 5000], 'underpaid: no Tokens');
      ok(/Underpaid/.test(orderIn(d, under).nowpayments.payments[0].review || ''), 'underpaid order flagged for the owner');
      eq(sjournal.journal(d).filter((e) => e.idemKey === 'order:' + bought.alpha + ':captured').length, 1, 'credited once');
      eq(cashOf(d, 'alpha').available, 0, 'bought Tokens are not withdrawable Real Money');
    }
    // B3. A 1v1 cash match with bought Tokens: Alpha beats Bravo.
    const report = async (who, id, winner) => msgOf(await post(who, '/matches/' + id + '/report', { winnerId: W[winner].id }));
    let m1;
    {
      const c = await post('alpha', '/matches/create', { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: '5', cashEntryDollars: '20', stakeSource: 'tokens', acceptCashTerms: '1', platformPreference: 'both', visibility: 'public', spectatorVisible: '1' });
      m1 = (c.location.match(/mat_[a-f0-9]+/) || [])[0];
      ok(m1, '1v1 cash match created: ' + c.status + ' ' + msgOf(c));
      ok(/Joined/.test(msgOf(await post('bravo', '/matches/' + m1 + '/join', { stakeSource: 'tokens', acceptCashTerms: '1' }))), 'Bravo joins');
      for (const who of ['alpha', 'bravo']) await post(who, '/matches/' + m1 + '/ready', {});
      await new Promise((r) => setTimeout(r, 1100));
      await report('alpha', m1, 'alpha'); await report('bravo', m1, 'alpha');
      const d = live(), m = d.matches.find((x) => x.id === m1);
      eq(m.status, 'settled', '1v1 settled');
      eq([cashOf(d, 'alpha').hold, pools(d, 'alpha').funded, pools(d, 'bravo').funded], [3600, 3000, 3000], 'winner $36 on hold; both stakes left the Token wallets');
    }
    // B4. A 2v2 cash match (each player pays their own entry): Charlie + Delta beat Alpha + Bravo.
    {
      const c = await post('alpha', '/matches/create', { mode: '2v2', region: 'EU', ruleset: 'Standard', firstTo: '5', cashEntryDollars: '10', stakeSource: 'tokens', acceptCashTerms: '1', platformPreference: 'both', visibility: 'public', spectatorVisible: '1', rosterChoice: 'team_aa000000000001|' + W.bravo.id, teammateEntry: 'split' });
      const id = (c.location.match(/mat_[a-f0-9]+/) || [])[0];
      ok(id, '2v2 cash match created: ' + c.status + ' ' + msgOf(c) + ' ' + ((c.body.match(/class="error"[^>]*>([^<]+)/) || [])[1] || ''));
      ok(/Joined/.test(msgOf(await post('charlie', '/matches/' + id + '/join', { stakeSource: 'tokens', acceptCashTerms: '1', rosterChoice: 'team_bb000000000002|' + W.delta.id, teammateEntry: 'split' }))), 'Charlie + Delta join');
      // A teammate accepts the cash-prize match terms themselves (asked once).
      await post('delta', '/terms/money/cash/accept', { agree: '1' });
      ok(lib('terms.js').accepted(live(), live().users.find((u) => u.id === W.delta.id), 'cash'), 'Delta accepted the cash terms');
      const readyNotes = [];
      for (const who of ['alpha', 'bravo', 'charlie', 'delta']) readyNotes.push(who + ': ' + msgOf(await post(who, '/matches/' + id + '/ready', { stakeSource: 'tokens', acceptCashTerms: '1' })));
      await new Promise((r) => setTimeout(r, 1100));
      await report('alpha', id, 'charlie'); await report('charlie', id, 'charlie');
      const d = live(), m = d.matches.find((x) => x.id === id);
      eq(m.status, 'settled', '2v2 settled: ' + readyNotes.join(' | ') + ' ' + JSON.stringify((m.events || []).slice(-3).map((e) => e.text)));
      eq([cashOf(d, 'charlie').hold, cashOf(d, 'delta').hold], [1800, 1800], '$40 escrow → $36 split between the two winners, on hold');
      eq([pools(d, 'alpha').funded, pools(d, 'bravo').funded, pools(d, 'charlie').funded, pools(d, 'delta').funded], [2000, 2000, 4000, 4000], 'each player\'s own $10 entry left their Tokens');
    }
    // B5. A disputed cash match: both captains claim Victory; staff decide it.
    {
      const c = await post('charlie', '/matches/create', { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: '5', cashEntryDollars: '10', stakeSource: 'tokens', acceptCashTerms: '1', platformPreference: 'both', visibility: 'public', spectatorVisible: '1' });
      const id = (c.location.match(/mat_[a-f0-9]+/) || [])[0];
      ok(id, 'match created');
      ok(/Joined/.test(msgOf(await post('delta', '/matches/' + id + '/join', { stakeSource: 'tokens', acceptCashTerms: '1' }))), 'joined');
      for (const who of ['charlie', 'delta']) await post(who, '/matches/' + id + '/ready', {});
      await new Promise((r) => setTimeout(r, 1100));
      await report('charlie', id, 'charlie'); await report('delta', id, 'delta');
      let d = live();
      ok(['disputed', 'staff_review'].includes(d.matches.find((x) => x.id === id).status), 'both claimed Victory: the match goes to staff');
      eq(sjournal.balance(d, 'match:' + id + ':escrow'), -2000, 'the $20 stays in escrow while staff decide');
      const r = await post('owner', '/admin/matches/' + id + '/decide', { outcome: 'award_creator', reason: 'Recording shows Charlie won 5-3' });
      ok(/./.test(msgOf(r)), 'decision: ' + msgOf(r));
      d = live();
      const m = d.matches.find((x) => x.id === id);
      eq([m.status, m.winnerId], ['settled', W.charlie.id], 'staff awarded the match to Charlie');
      eq([sjournal.balance(d, 'match:' + id + ':escrow'), cashOf(d, 'charlie').hold], [0, 1800 + 1800], 'escrow paid out once: $18 more on hold for Charlie');
    }
    // B6. After the hold: Alpha withdraws to a USDT address and the owner pays it by hand.
    {
      await stop();
      const d = live();
      for (const h of d.finance.cashHolds) if (!h.releasedAt) h.releaseAt = new Date(Date.now() - 1000).toISOString();
      fs.writeFileSync(dbFile, JSON.stringify(d, null, 2));
      await boot();
      await waitFor(() => cashOf(live(), 'alpha').available === 3600, 15000, 'hold release');
      const wallet = await get('alpha', '/wallet');
      ok(/name="accountConfirm"/.test(wallet.body) && /Ethereum network \(ERC-20\) only/.test(wallet.body), 'the Wallet asks for an Ethereum address, twice');
      eq(msgOf(await post('alpha', '/wallet/payout-method', { account: ADDR, accountConfirm: ADDR.slice(0, -1) + 'e' })), 'The two addresses do not match. Nothing was saved.', 'two different addresses are refused');
      ok(/typo/.test(msgOf(await post('alpha', '/wallet/payout-method', { account: '0x5aaeb6053F3E94C9b9A09f33669435E7Ef1BeAed', accountConfirm: '0x5aaeb6053F3E94C9b9A09f33669435E7Ef1BeAed' }))), 'a mistyped checksum is refused');
      ok(/saved/.test(msgOf(await post('alpha', '/wallet/payout-method', { account: ADDR, accountConfirm: ADDR }))), 'address saved');
      const w = await post('alpha', '/wallet/withdraw', { amount: '20', requestKey: 'wk_launch_1', quotedPayoutCents: '1700', acceptWithdrawTerms: '1' });
      ok(/Withdrawal requested/.test(msgOf(w)), 'withdrawal requested: ' + msgOf(w));
      let wd = live().finance.withdrawals.find((x) => x.requestKey === 'wk_launch_1');
      eq([wd.status, wd.payoutCents], ['approved', 1700], 'approved, $17 to send');
      await new Promise((r) => setTimeout(r, 2500));
      eq(live().finance.withdrawals.find((x) => x.id === wd.id).status, 'approved', 'nothing is sent automatically (manual payouts)');
      await ownerCode();
      const page = await get('owner', '/admin/finance');
      ok(page.body.includes(ADDR) && /Payouts to send/.test(page.body) && page.body.includes('17.00 USDT'), 'Admin → Finance lists the payout with the full address and the exact USDT amount');
      ok(/Do not send anything yet/.test(msgOf(await post('owner', '/admin/finance/payouts/' + wd.id + '/start', {}))), 'owner starts the payout and is told not to send yet');
      ok(/preparing: do not send yet/.test((await get('owner', '/admin/finance')).body), 'Admin → Finance shows the payout as preparing, with no transaction form');
      await waitFor(() => live().finance.withdrawals.find((x) => x.id === wd.id).manualPayout.phase === 'send', 15000, 'payout prepared');
      ok(/with nonce <b>0<\/b>/.test((await get('owner', '/admin/finance')).body), 'once the nonce is stored, Admin → Finance shows what to send and with which nonce');
      ok(/no longer be cancelled/.test(msgOf(await post('alpha', '/wallet/withdrawals/' + wd.id + '/cancel', {}))), 'the player can no longer cancel it');
      // "Not sent" over HTTP: held without a proven cancellation, and no owner release in the first 24 hours.
      const nsMsg = msgOf(await post('owner', '/admin/finance/payouts/' + wd.id + '/fail', { reason: 'Checking the not sent flow first' }));
      ok(/money stays held/.test(nsMsg) && /cancellation/.test(nsMsg), '"Not sent" without a cancellation: ' + nsMsg);
      await waitFor(() => { const x = live().finance.withdrawals.find((y) => y.id === wd.id).manualPayout; return x.notSent?.state === 'needs_proof' && Number.isInteger(x.startNonce) && Number.isInteger(x.notSent.pendingSeen); }, 15000, 'not-sent check');
      const held = (await get('owner', '/admin/finance')).body;
      ok(/held \(no proven cancellation\)/.test(held) && /name="cancelTxHash"/.test(held) && /nonce 0 or higher/.test(held), 'Admin → Finance shows the held request, the cancellation field and the nonce it needs');
      const rel = await post('owner', '/admin/finance/payouts/' + wd.id + '/release', { confirm: 'I confirm no transaction for this payout can still be mined', reason: 'Nothing was ever signed for this payout' });
      ok(rel.status >= 400 || !/Released/.test(msgOf(rel)), 'there is no owner release route');
      eq([live().finance.withdrawals.find((x) => x.id === wd.id).status, cashOf(live(), 'alpha').available], ['processing', 1600], 'nothing refunded');
      const hash = '0x' + crypto.randomBytes(32).toString('hex');
      ok(/Transaction recorded/.test(msgOf(await post('owner', '/admin/finance/payouts/' + wd.id + '/confirm', { txHash: hash, amountUsdt: '17.00', networkFee: '0.85', nonce: '0' }))), 'owner records the transaction hash (and its nonce)');
      await new Promise((r) => setTimeout(r, 2500));
      eq([live().finance.withdrawals.find((x) => x.id === wd.id).status, live().finance.withdrawals.find((x) => x.id === wd.id).payoutRef], ['processing', undefined], 'a hash that is not on Ethereum pays nothing');
      ok(/checking on Ethereum/.test((await get('owner', '/admin/finance')).body), 'Admin → Finance shows the payout being checked on Ethereum');
      node.addTx(hash, { to: ADDR, cents: 1700, block: 995, nonce: 0 });
      await new Promise((r) => setTimeout(r, 2500));
      eq(live().finance.withdrawals.find((x) => x.id === wd.id).manualPayout.verification.reason, 'Waiting for confirmations (6 of 12).', 'found on Ethereum, waiting for confirmations');
      node.latest = 1010;
      await waitFor(() => live().finance.withdrawals.find((x) => x.id === wd.id).status === 'completed', 15000, 'on-chain verification');
      const d2 = live();
      eq(d2.finance.withdrawals.find((x) => x.id === wd.id).manualPayout.verification.state, 'verified_onchain', 'verified on Ethereum by the payout job');
      wd = d2.finance.withdrawals.find((x) => x.id === wd.id);
      eq([wd.status, wd.payoutRef, wd.actualFeeCents, cashOf(d2, 'alpha').available], ['completed', hash, 85, 1600], 'paid and recorded; $16 left');
      ok((await get('alpha', '/wallet')).body.includes('https://etherscan.io/tx/' + hash), 'the player sees the transaction');
      eq(sjournal.balance(d2, 'payout:in_flight'), 0, 'nothing in flight');
      eq((d2.auditLog || []).filter((e) => e.targetId === wd.id && /^withdrawal_manual_/.test(e.action)).map((e) => e.action).sort(), ['withdrawal_manual_claimed', 'withdrawal_manual_not_sent_requested', 'withdrawal_manual_prepared', 'withdrawal_manual_started', 'withdrawal_manual_verified'], 'started, prepared, "not sent", claimed and verified are audited');
      sbooks(d2, 'Part B');
      ok(seconomy.position(d2).healthy, 'reserves still healthy');
    }
    // B6. A 5 Token Bitcoin purchase under NOWPayments' minimum for Bitcoin (owner test, October
    // 2026): NOWPayments refuses the invoice, so no payment is started. The order page says so
    // (never "Waiting for payment"), explains NOWPayments' minimum (read from its API) and offers
    // another cryptocurrency or a larger package. The $5 package stays on sale.
    {
      api.min.btc = 9.27; api.refuse.btc = 9.27;
      const invoicesBefore = api.invoices.size;
      const r = await post('bravo', '/wallet/buy', { packageId: 'pkg_5', kind: 'tokens', provider: 'nowpayments:BTC', acceptTerms: '1' });
      const id = (r.location.match(/ord_[a-f0-9]{16}/) || [])[0];
      ok(r.status === 303 && id, 'the 5 Token package is still sold: ' + r.location + ' ' + msgOf(r));
      const pay = await get('bravo', '/wallet/orders/' + id + '/pay');
      eq(pay.status, 303, 'answered with a redirect');
      ok(pay.location.startsWith('/wallet?buy=1&package=pkg_5&msg=') && /^Bitcoin \(BTC\) needs at least about \$9\.27 at NOWPayments \(its minimum\)\. Choose another cryptocurrency or a larger package\. No payment was started\.$/.test(msgOf(pay)), 'no NOWPayments page opens: back to the Wallet pop-up with the package picked and a short message: ' + pay.location);
      eq(api.invoices.size, invoicesBefore, 'NOWPayments made no invoice');
      const o = orderIn(live(), id);
      eq([o.status, Boolean(o.nowpayments?.invoiceId), o.nowpaymentsMinimum?.coin, o.nowpaymentsMinimum?.minCents], ['created', false, 'BTC', 927], 'the order records NOWPayments\' minimum for Bitcoin ($9.27, from its API)');
      const page = (await get('bravo', '/wallet/orders/' + id)).body;
      eq((page.match(/<h1>([^<]*)<\/h1>/) || [])[1], 'No payment started', 'the order page says no payment was started');
      ok(!/Waiting for payment|waiting for the payment provider|Continue to NOWPayments|Cancel this payment/i.test(page), 'and not "Waiting for payment"');
      ok(/No payment was started, and nothing was charged/.test(page) && /which is about \$9\.27 right now/.test(page), 'it explains NOWPayments\' minimum with its current figure');
      ok(/name="provider" value="nowpayments:USDT">/.test(page) && /name="packageId" value="pkg_50">/.test(page) && /<input type="hidden" name="acceptTerms" value="1">/.test(page), 'it offers another cryptocurrency and larger packages (terms already accepted)');
      ok(/No payment started/.test((await get('bravo', '/wallet/orders')).body), 'Your orders agrees');
      // Another cryptocurrency for the same package: a normal checkout.
      const usdt = await post('bravo', '/wallet/buy', { packageId: 'pkg_5', kind: 'tokens', provider: 'nowpayments:USDT', acceptTerms: '1' });
      eq(usdt.status, 303, 'the same package in USDT: ' + msgOf(usdt));
      await checkout('bravo', usdt.location);
      // A larger package in Bitcoin: a normal checkout.
      const big = await post('bravo', '/wallet/buy', { packageId: 'pkg_50', kind: 'tokens', provider: 'nowpayments:BTC', acceptTerms: '1' });
      eq(big.status, 303, 'a larger package in Bitcoin: ' + msgOf(big));
      await checkout('bravo', big.location);
      eq(live().settings.finance.packages.find((p) => p.id === 'pkg_5').priceCents, 599, 'the $5 package price is unchanged');
      api.refuse.btc = 0; api.min.btc = 1;
    }
    eq(serverErrors, [], 'no server errors');
  } finally {
    await stop();
    apiServer.close();
    node.server.close();
  }
}
