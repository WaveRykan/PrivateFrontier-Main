'use strict';
// Public launch with Plisio (owner decision, October 2026): players buy Tokens with BTC or USDT
// (ERC-20), bought Tokens clear through Plisio settlement, cleared Tokens enter cash-prize matches,
// winnings go on hold and are then withdrawn, and the owner pays withdrawals by hand in USDT
// (ERC-20) and records each payout. No real money and no network: a stand-in answers for
// api.plisio.net, and data/db.json is never touched.
//
//   Part A (in memory): the gates (nothing opens without PLISIO_PUBLIC, the Token sales switch and
//   every condition; the Plisio settlement limit is a condition; payouts need PAYOUTS_MANUAL_USDT),
//   every payment outcome for a player (paid, duplicate callbacks and job runs, underpaid also
//   when Plisio says "completed", overpaid, expired with a partial payment, another invoice, a
//   forged callback, a refund the owner made in Plisio), settlement within the limit, the owner's
//   business deposit through Plisio, Tokens never withdrawable, Ethereum address checks, and the
//   manual payout steps (start, confirm with the transaction hash, not sent) with their refusals.
//   The books (journal, backing, pools, payments) are checked after every part.
//   Part B (HTTP, the real server.js in a throw-away folder in sandbox money mode, which only
//   replaces the launch checklist and the country rules; Plisio, matches and payouts are the real
//   code): players buy through /wallet/buy → Plisio invoice → signed callback → the payout job
//   credits and settles; an underpaid order and a duplicate callback change nothing; a 1v1 cash
//   match and a 2v2 cash match are played with the bought Tokens; a disputed cash match is decided
//   by staff; winnings are held, released, and withdrawn to a USDT address; the owner starts and
//   confirms the payout with a two-step code; the books balance at the end.
//
//   node scripts/plisio-launch-smoke.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');

const SECRET = 'plisio-launch-secret-' + crypto.randomBytes(8).toString('hex');
const EDGE = 'launch-edge-secret-0123456789abcdef';
process.env.LEDGER_SECRET = process.env.LEDGER_SECRET || 'plisio-launch-ledger-key-0123456789ab';
process.env.PF_QUIET_SECURITY_LOG = '1';
process.env.PLISIO_SECRET_KEY = SECRET;
process.env.PUBLIC_URL = 'https://tokenblox.example';
process.env.TRUST_PROXY = 'cloudflare';
process.env.CF_EDGE_SECRET = EDGE;
for (const k of ['PLISIO_OWNER_TEST', 'PLISIO_PUBLIC', 'PAYOUTS_MANUAL_USDT', 'NODE_ENV', 'TOKENBLOX_SANDBOX', 'TESTPAY_WEBHOOK_SECRET', 'ETH_RPC_URL', 'ETH_MIN_CONFIRMATIONS', 'PAYOUT_FROM_ADDRESS']) delete process.env[k];

const APP = path.join(__dirname, '..');
const store = require('../lib/store');
const plisio = require('../lib/plisio');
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
function signed(fields, secret = SECRET) {
  const body = { ...fields };
  body.verify_hash = crypto.createHmac('sha1', secret).update(JSON.stringify(fields)).digest('hex');
  return JSON.stringify(body);
}
// Plisio's callback for an order (USDT ERC-20, client pays the commission: invoice_sum is the
// order, invoice_total_sum = sum + commission), as in its documentation.
function callbackFor(order, status, amount, extra = {}) {
  const sum = (order.totalCents / 100).toFixed(6), comm = '0.500000';
  return { txn_id: order.plisio.txnId, ipn_type: 'invoice', merchant: 'TokenBlox', merchant_id: '6650aa', amount, currency: 'USDT', psys_cid: 'USDT', order_number: order.id, order_name: 'TokenBlox Tokens', confirmations: '12', status, source_currency: 'USD', source_amount: (order.totalCents / 100).toFixed(2), source_rate: '1.000000', invoice_commission: comm, invoice_sum: sum, invoice_total_sum: order.plisio.invoiceTotalSum, comment: '', ...extra };
}
// Stand-in for api.plisio.net (fetchImpl for Part A; the same logic serves HTTP in Part B).
function plisioApi() {
  const ops = new Map(), balances = { BTC: '0', USDT: '0' }, rates = { BTC: '0.00001600', USDT: '1.000000' };
  let n = 0;
  const answer = (u) => {
    if (u.searchParams.get('api_key') !== SECRET) return [401, { status: 'error', data: { name: 'Unauthorized', code: 401 } }];
    if (u.pathname.endsWith('/invoices/new')) {
      const id = 'f0e1d2c3b4a5' + String(++n).padStart(12, '0');
      const usd = Number(u.searchParams.get('source_amount'));
      const total = u.searchParams.get('currency') === 'BTC' ? (usd * 0.000016 * 1.005).toFixed(8) : (usd + 0.5).toFixed(6);
      ops.set(id, { id, status: 'new', currency: u.searchParams.get('currency'), order: u.searchParams.get('order_number') });
      return [200, { status: 'success', data: { txn_id: id, invoice_url: 'https://plisio.net/invoice/' + id, invoice_total_sum: total } }];
    }
    const bm = u.pathname.match(/\/balances\/([A-Z]+)$/);
    if (bm) return [200, { status: 'success', data: { psys_cid: bm[1], currency: bm[1], balance: balances[bm[1]] } }];
    if (u.pathname.endsWith('/currencies/USD')) return [200, { status: 'success', data: Object.entries(rates).map(([cid, r]) => ({ name: cid, cid, currency: cid, rate_usd: r, fiat: 'USD' })) }];
    const m = u.pathname.match(/\/operations\/([A-Za-z0-9]+)$/);
    if (m) return ops.has(m[1]) ? [200, { status: 'success', data: { id: m[1], status: ops.get(m[1]).status } }] : [404, { status: 'error', data: { code: 111 } }];
    return [404, { status: 'error', data: { name: 'Not Found' } }];
  };
  const fetchImpl = async (url) => { const [status, body] = answer(new URL(url)); return { status, text: async () => JSON.stringify(body) }; };
  return { ops, balances, rates, answer, fetchImpl };
}
const runSync = (db, api, nowMs = Date.now()) => plisio.sync(() => db, () => {}, { fetchImpl: api.fetchImpl, nowMs });
// Local stand-in for an Ethereum mainnet JSON-RPC node (ETH_RPC_URL): addTx records a transaction
// with one Transfer event (USDT from the payout wallet by default), answered by
// eth_getTransactionReceipt and eth_getLogs; pendingNonce/minedNonce answer eth_getTransactionCount
// and headTime the newest block's time (null = now).
function ethNode() {
  const node = { chainId: '0x1', latest: 1000, txs: new Map(), blocks: new Map(), calls: 0, pendingNonce: 0, minedNonce: 0, headTime: null };
  node.addTx = (hash, { to, cents, token = usdtCheck.USDT_CONTRACT, status = '0x1', block = 990, time = Math.ceil(Date.now() / 1000), from = PAYOUT_WALLET }) => {
    const log = { address: token, topics: [usdtCheck.TRANSFER_TOPIC, usdtCheck.topicFor(from), usdtCheck.topicFor(to)], data: '0x' + (BigInt(cents) * 10000n).toString(16).padStart(64, '0'), removed: false, transactionHash: hash, blockNumber: '0x' + block.toString(16) };
    const blockNumber = '0x' + block.toString(16), blockData = { number: blockNumber, timestamp: '0x' + Math.floor(time).toString(16) };
    node.blocks.set(blockNumber, blockData);
    node.txs.set(hash.toLowerCase(), { receipt: { transactionHash: hash, status, blockNumber, logs: [log] }, block: blockData });
  };
  node.server = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => { b += c; });
    req.on('end', () => {
      node.calls++;
      const { id, method, params } = JSON.parse(b);
      const tx = (h) => node.txs.get(String(h).toLowerCase());
      const result = method === 'eth_chainId' ? node.chainId : method === 'eth_blockNumber' ? '0x' + node.latest.toString(16)
        : method === 'eth_getTransactionReceipt' ? tx(params[0])?.receipt || null
          : method === 'eth_getBlockByNumber' ? (params[0] === '0x' + node.latest.toString(16) && !node.blocks.has(params[0]) ? { number: params[0], timestamp: '0x' + (node.headTime ?? Math.floor(Date.now() / 1000)).toString(16) } : node.blocks.get(params[0]) || null)
            : method === 'eth_getTransactionCount' ? '0x' + (params[1] === 'pending' ? node.pendingNonce : node.minedNonce).toString(16)
              // Logs of successful transactions only, as on the chain.
              : method === 'eth_getLogs' ? [...node.txs.values()].filter((t) => t.receipt.status === '0x1').flatMap((t) => t.receipt.logs).filter((l) => String(l.address).toLowerCase() === String(params[0].address).toLowerCase() && (!params[0].topics[2] || l.topics[2] === params[0].topics[2]) && BigInt(l.blockNumber) >= BigInt(params[0].fromBlock) && BigInt(l.blockNumber) <= BigInt(params[0].toBlock)) : null;
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });
  });
  node.listen = () => new Promise((r) => node.server.listen(0, '127.0.0.1', r)).then(() => 'http://127.0.0.1:' + node.server.address().port + '/');
  return node;
}

async function order(db, api, user, pkg = 'pkg_10', kind = 'tokens', amountCents = null) {
  const r = payments.createOrder(db, U(db, user), { packageId: pkg, kind, amountCents, providerName: 'plisio', coin: 'USDT', termsVersion: 'test' });
  assert.ok(r.order, JSON.stringify(r));
  const inv = await plisio.createInvoice(r.order, U(db, user), { fetchImpl: api.fetchImpl });
  assert.ok(inv.record, JSON.stringify(inv));
  r.order.plisio = inv.record;
  return r.order;
}
// Plisio confirms the order: its API says completed and a signed callback names the amounts.
function paidAtPlisio(db, api, o, amount = o.plisio.invoiceTotalSum, status = 'completed') {
  api.ops.get(o.plisio.txnId).status = status;
  return plisio.receiveCallback(db, signed(callbackFor(o, status, amount)), {}, '127.0.0.1');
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
    ok(!plisio.enabled() && !plisio.live(), 'a secret key alone switches nothing on');
    process.env.PLISIO_PUBLIC = '1';
    ok(plisio.enabled() && plisio.live() && payments.liveProviderConfigured(), 'PLISIO_PUBLIC=1: Plisio is a live provider');
    ok(plisio.allowedFor(db, U(db, ALPHA)), 'players may use Plisio in public mode');
    ok(!plisio.allowedFor(db, U(db, ALPHA), 'capital') && plisio.allowedFor(db, U(db, OWNER), 'capital'), 'business deposits are the owner\'s alone');
    ok(!plisio.ownerBypass(db, U(db, OWNER)), 'without PLISIO_OWNER_TEST the owner has no bypass either');
    ok(!fa.tokenSalesActive(db), 'Token sales stay closed until the owner switches them on');
    eq(payments.createOrder(db, U(db, ALPHA), { packageId: 'pkg_10', providerName: 'plisio', coin: 'USDT', termsVersion: 't' }).error, 'Buying Tokens is not available yet. Nothing was charged.', 'a player is refused on the server while Token sales are closed');
    eq(payments.createOrder(db, U(db, OWNER), { packageId: 'pkg_10', providerName: 'plisio', coin: 'USDT', termsVersion: 't' }).error, 'Buying Tokens is not available yet. Nothing was charged.', 'and so is the owner (no owner test)');
    const sales = () => Object.fromEntries(fa.tokenSalesChecklist(db).map((c) => [c.key, c.ok]));
    eq([sales().provider, sales().edge, sales().countries, sales().plisio_settlement, sales().storage, sales().mfa], [true, true, true, false, false, false], 'conditions: provider, edge and countries met; the settlement limit, PostgreSQL and the owner\'s two-step codes not yet');
    ok(/every condition/.test(fa.saveSettings(db, U(db, OWNER), { tokenSalesEnabled: '1' }).error || ''), 'Token sales cannot be switched on before every condition is met');
    launchReady(db);
    ok(!sales().plisio_settlement, 'the Plisio settlement limit is still $0');
    ok(!fa.saveSettings(db, U(db, OWNER), { plisioHeldCapCents: '500' }).error, 'owner sets the limit to $500');
    ok(Object.values(sales()).every(Boolean), 'every Token sales condition met');
    ok(!fa.saveSettings(db, U(db, OWNER), { tokenSalesEnabled: '1' }).error && fa.tokenSalesActive(db), 'the owner switches Token sales on');
    ok(payments.createOrder(db, U(db, ALPHA), { packageId: 'pkg_10', providerName: 'plisio', coin: 'USDT', termsVersion: 't' }).order, 'now a player can order with Plisio');
    ok(/Bitcoin|Tether/.test(payments.createOrder(db, U(db, ALPHA), { packageId: 'pkg_10', providerName: 'plisio', coin: 'USDT_TRX', termsVersion: 't' }).error || ''), 'only BTC and USDT on Ethereum');
    db.settings.finance.emergencyPause = true;
    ok(!plisio.allowedFor(db, U(db, ALPHA)) && !fa.tokenSalesActive(db), 'the emergency pause closes Plisio at once');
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
  const api = plisioApi();
  {
    const db = world();
    launchReady(db);
    fa.saveSettings(db, U(db, OWNER), { plisioHeldCapCents: '500' });
    fa.saveSettings(db, U(db, OWNER), { tokenSalesEnabled: '1' });
    ok(fa.tokenSalesActive(db), 'Token sales on');
    // Paid in full; the callback twice, the job three times: credited once.
    const o1 = await order(db, api, ALPHA);
    eq(o1.totalCents, 1299, 'the order is the package price (Plisio adds its commission on its own page: no surcharge)');
    paidAtPlisio(db, api, o1);
    eq(plisio.receiveCallback(db, signed(callbackFor(o1, 'completed', o1.plisio.invoiceTotalSum)), {}, '127.0.0.1').message, 'Already recorded.', 'a repeated callback is recognised');
    await runSync(db, api); await runSync(db, api); await runSync(db, api);
    eq(o1.status, 'captured', 'confirmed through Plisio\'s API');
    eq(finance.poolBalances(db, ALPHA.id).funded_pending, 1000, '10 Tokens credited once, clearing (no business funds yet: not instant)');
    eq(journal.journal(db).filter((e) => e.idemKey === 'order:' + o1.id + ':captured').length, 1, 'one capture in the journal');
    eq(o1.plisio.fee?.status, 'ok', 'Plisio\'s commission is read from its own figures');
    eq([o1.plisio.fee.payer, o1.plisio.fee.feeCents], ['client', 0], 'the buyer paid Plisio\'s commission: no cost to TokenBlox');
    // A forged callback (wrong key) is refused and changes nothing.
    const forged = plisio.receiveCallback(db, signed(callbackFor(o1, 'completed', '999'), 'not-the-key-0123456789'), {}, '127.0.0.1');
    eq(forged.status, 422, 'forged callback refused');
    // Underpaid, even when Plisio's own tolerance calls it completed: no Tokens.
    const o2 = await order(db, api, BRAVO);
    paidAtPlisio(db, api, o2, '12.000000');
    await runSync(db, api);
    eq([o2.status, finance.poolBalances(db, BRAVO.id).funded_pending, finance.poolBalances(db, BRAVO.id).funded], ['created', 0, 0], 'underpaid: no Tokens');
    ok(/Underpaid/.test(o2.plisio.review || ''), 'the owner is told to check it: ' + o2.plisio.review);
    // Expired after a partial payment: failed, no Tokens, the owner is told to return it.
    const o3 = await order(db, api, BRAVO);
    plisio.receiveCallback(db, signed(callbackFor(o3, 'expired', '3.000000')), {}, '127.0.0.1');
    api.ops.get(o3.plisio.txnId).status = 'expired';
    await runSync(db, api);
    eq(o3.status, 'failed', 'expired invoice: order failed');
    ok((db.finance.riskFlags || []).some((f) => f.type === 'plisio_partial_payment' && f.detail.includes(o3.id)), 'partial payment flagged for a manual return');
    // Overpaid (Plisio "mismatch"): the order's Tokens only, and the owner is told.
    const o4 = await order(db, api, BRAVO);
    paidAtPlisio(db, api, o4, '20.000000', 'mismatch');
    await runSync(db, api);
    eq([o4.status, finance.poolBalances(db, BRAVO.id).funded_pending], ['captured', 1000], 'overpaid: exactly the package\'s Tokens');
    ok((db.finance.riskFlags || []).some((f) => f.type === 'plisio_overpaid'), 'overpayment flagged');
    // A callback for another invoice id of the same order (switched coin) is never credited.
    const o5 = await order(db, api, BRAVO);
    const other = { ...callbackFor(o5, 'completed', o5.plisio.invoiceTotalSum), txn_id: 'ffffffffffff000000000099' };
    plisio.receiveCallback(db, signed(other), {}, '127.0.0.1');
    await runSync(db, api);
    eq(o5.status, 'created', 'another invoice id is not credited');
    // Settlement: within the $500 limit, once Plisio's balance holds the money (the two paid
    // orders left 12.99 USDT each there; Plisio's commission was paid on top by the buyers).
    api.balances.USDT = '25.980000';
    await runSync(db, api, Date.now() + 3 * 60000);
    ok(o1.settledAt && o4.settledAt, 'both confirmed payments settled within the limit');
    eq([finance.poolBalances(db, ALPHA.id).funded, finance.poolBalances(db, ALPHA.id).funded_pending], [1000, 0], 'Alpha\'s Tokens are cleared: usable for cash matches');
    // A refund the owner made by hand in Plisio: the Tokens go back.
    const r = plisio.recordManualRefund(db, U(db, OWNER), o4.id, 'Refunded in Plisio at the player\'s request');
    ok(r.ok && o4.status === 'refunded', 'refund recorded');
    eq(finance.poolBalances(db, BRAVO.id).funded, 0, 'the refunded order\'s Tokens are gone');
    eq(plisio.recordManualRefund(db, U(db, OWNER), o4.id, 'Refunded in Plisio again by mistake').error, 'This refund is already recorded.', 'a refund is recorded once');
    ok(plisio.recordManualRefund(db, U(db, ALPHA), o1.id, 'not the owner trying this').error, 'only the owner records refunds');
    // Tokens are never withdrawable: withdrawals come only from Real Money winnings.
    eq(cash.cashBalances(db, ALPHA.id).available, 0, 'bought Tokens are not Real Money');
    books(db, 'A2');
  }

  // ---------------- A3. the owner's business deposit through Plisio; instant Tokens ----------------
  {
    const db = world();
    launchReady(db);
    fa.saveSettings(db, U(db, OWNER), { plisioHeldCapCents: '100000' });
    fa.saveSettings(db, U(db, OWNER), { tokenSalesEnabled: '1' });
    ok(payments.createOrder(db, U(db, ALPHA), { kind: 'capital', amountCents: 50000, providerName: 'plisio', coin: 'USDT', termsVersion: 'owner' }).error, 'a player cannot pay business money in');
    const dep = await order(db, api, OWNER, null, 'capital', 50000);
    eq([dep.kind, dep.totalCents], ['capital', 50000], '$500 business deposit');
    ok(/business deposit/.test(plisio.invoiceParams(dep).order_name), 'named as a deposit on Plisio\'s page');
    paidAtPlisio(db, api, dep);
    api.balances.USDT = '500.000000';
    await runSync(db, api, Date.now() + 10 * 60000);
    eq(journal.balance(db, 'equity:owner_capital'), -50000, 'booked as owner capital');
    ok(dep.settledAt, 'settled within the limit');
    ok(economy.position(db).available > 0, 'business funds available: ' + economy.position(db).available);
    // With business funds covering it, a player's purchase is usable at once.
    const o = await order(db, api, ALPHA, 'pkg_50');
    paidAtPlisio(db, api, o);
    await runSync(db, api, Date.now() + 20 * 60000);
    eq([o.instant, finance.poolBalances(db, ALPHA.id).funded], [true, 5000], 'instant Tokens when business funds cover them');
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
    const db = world();
    launchReady(db);
    fa.saveSettings(db, U(db, OWNER), { plisioHeldCapCents: '100000' });
    fa.saveSettings(db, U(db, OWNER), { tokenSalesEnabled: '1' });
    const dep = await order(db, api, OWNER, null, 'capital', 50000);
    paidAtPlisio(db, api, dep);
    api.balances.USDT = '1000.000000';
    await runSync(db, api, Date.now() + 30 * 60000);
    for (const p of [ALPHA, BRAVO]) { const o = await order(db, api, p, 'pkg_50'); paidAtPlisio(db, api, o); }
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
      ok(/already recorded/.test(cash.confirmManualPayout(db, U(db, OWNER), w2.id, { txHash: hash, amountUsdt: '17.00', networkFee: '1' }).error), 'a transaction hash is used once');
      // A recorded transaction being checked blocks "not sent".
      const failedTx = '0x' + crypto.randomBytes(32).toString('hex');
      ok(cash.confirmManualPayout(db, U(db, OWNER), w2.id, { txHash: failedTx, amountUsdt: '17.00', networkFee: '1' }).pending, 'a transaction is recorded');
      ok(/being checked on Ethereum/.test(cash.failManualPayout(db, U(db, OWNER), w2.id, 'Wallet was out of gas, nothing was sent').error || ''), '"not sent" is refused while a recorded transaction is being checked');
      node.addTx(failedTx, { to: ADDR, cents: 1700, block: 1001, status: '0x0' });
      await job();
      ok(w2.manualPayout.verification.state === 'rejected' && /failed on the chain/.test(w2.manualPayout.verification.reason), 'the transaction failed on the chain: claim rejected');
      ok(/at least 10/.test(cash.failManualPayout(db, U(db, OWNER), w2.id, 'no').error), 'a reason is required');
      const req2 = cash.failManualPayout(db, U(db, OWNER), w2.id, 'Wallet was out of gas, nothing was sent');
      ok(req2.ok && req2.pending, '"not sent" is recorded as a request');
      eq([w2.status, balance(), failedEntries(w2.id).length], ['processing', 3200, 0], 'no refund yet: the money stays in flight');
      ok(/already recorded/.test(cash.failManualPayout(db, U(db, OWNER), w2.id, 'Wallet was out of gas, nothing was sent').error || ''), 'one request at a time');
      // The payout wallet has a transaction waiting to be mined: it could be this payout.
      node.pendingNonce = 8; node.minedNonce = 7;
      process.env.PF_TEST_NOT_SENT_WAIT_MS = '0';
      await job();
      eq([ns().state, w2.status, balance()], ['wait', 'processing', 3200], 'a pending transaction from the payout wallet stops the refund');
      node.pendingNonce = 8; node.minedNonce = 8;
      // The node is behind: never refund on stale data.
      node.headTime = Math.floor(Date.now() / 1000) - 600;
      await job();
      eq([ns().state, /behind/.test(ns().reason), w2.status], ['error', true, 'processing'], 'a node that is behind stops the refund');
      node.headTime = null;
      // Nothing sent, but not 30 minutes yet.
      process.env.PF_TEST_NOT_SENT_WAIT_MS = String(30 * 60000);
      await job();
      eq([ns().state, w2.status, balance()], ['waiting', 'processing', 3200], 'nothing found: the refund still waits 30 minutes after the request');
      process.env.PF_TEST_NOT_SENT_WAIT_MS = '0';
      await job();
      eq([ns().state, w2.status, balance(), failedEntries(w2.id).length], ['refunded', 'failed', 5200, 1], 'Ethereum shows nothing was sent: refunded once, into available Real Money');
      eq(await job(), 0, 'nothing left to check');
      eq(failedEntries(w2.id).length, 1, 'refunded only once');
    }
    books(db, 'A5');
    const steps = (db.auditLog || []).filter((e) => /^withdrawal_manual_/.test(e.action)).map((e) => e.action).sort();
    eq(steps, ['withdrawal_manual_claim_rejected', 'withdrawal_manual_claimed', 'withdrawal_manual_claimed', 'withdrawal_manual_not_sent', 'withdrawal_manual_not_sent_requested', 'withdrawal_manual_started', 'withdrawal_manual_started', 'withdrawal_manual_verified'], 'every payout step is audited');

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
      const short = H();
      node.latest = 1100;
      node.addTx(short, { to: ADDR, cents: 1600, block: 1090 });
      ok(cash.confirmManualPayout(db, U(db, OWNER), w4.id, { txHash: short, amountUsdt: '17.00', networkFee: '1' }).pending, 'the owner records a transfer that was 16.00 USDT, not 17.00');
      await job();
      ok(w4.manualPayout.verification.state === 'rejected', 'rejected: wrong amount');
      ok(cash.failManualPayout(db, U(db, OWNER), w4.id, 'Thought nothing went out, refund please').pending, '"not sent" recorded');
      process.env.PF_TEST_NOT_SENT_WAIT_MS = '0';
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
        const r = await usdtCheck.sentSince({ address: addr, payoutCents: 2500, sinceMs: since });
        ok(r.state === 'sent' && r.found[0].from === other, 'exactly the payout from another wallet: refund stopped');
        eq((await usdtCheck.sentSince({ address: addr, payoutCents: 2400, sinceMs: since })).state, 'clear', 'a different amount from another wallet (the player\'s own money) does not stop it');
        eq((await usdtCheck.sentSince({ address: addr, payoutCents: 2500, sinceMs: Date.now() + 60000 })).state, 'clear', 'a transfer from before the request does not stop it');
      }
      delete process.env.PF_TEST_NOT_SENT_WAIT_MS;
      eq(journal.balance(db, 'payout:in_flight'), -w4.amountCents, 'only the stopped payout is still in flight (held, not refunded)');
      node.server.close();
      for (const k of ['ETH_RPC_URL', 'PAYOUT_FROM_ADDRESS']) delete process.env[k];
    }
    books(db, 'A5/A6');
    delete process.env.PAYOUTS_MANUAL_USDT;
  }

  console.log('Part A passed (' + checks + ' checks)');
  await partB();
  console.log('TokenBlox Plisio launch checks passed (' + checks + ' checks)');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });

// ======================================================================= Part B (HTTP)
async function partB() {
  const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-plisio-launch-'));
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

  // Local stand-in for api.plisio.net, reached over HTTP by the server (PLISIO_API_BASE).
  const api = plisioApi();
  const apiServer = http.createServer((req, res) => { const [status, body] = api.answer(new URL(req.url, 'http://x')); res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); });
  await new Promise((r) => apiServer.listen(0, '127.0.0.1', r));
  // Local Ethereum node: the owner's USDT payout is verified on it before it counts as paid.
  const node = ethNode();
  const ETH_RPC = await node.listen();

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
  db.settings.finance = { ...(db.settings.finance || {}), plisioHeldCapCents: 200000, packages: [{ id: 'pkg_50', priceCents: 5699, tokens: 5000, bonusTokens: 0, active: true }, { id: 'pkg_100', priceCents: 11099, tokens: 10000, bonusTokens: 0, active: true }] };
  const sessions = {};
  for (const [k, u] of Object.entries(W)) sessions[k] = lib('auth.js').createSession(db, u.id, { ip: '127.0.0.1', userAgent: 'plisio-launch-smoke' });
  fs.writeFileSync(dbFile, JSON.stringify(db, null, 2));

  const serverErrors = [];
  const boot = () => {
    child = spawn(process.execPath, ['server.js'], { cwd: SANDBOX, stdio: ['ignore', 'ignore', 'pipe'], env: { PATH: process.env.PATH, NODE_ENV: 'development', PORT: String(PORT), LEDGER_SECRET: process.env.LEDGER_SECRET, PF_QUIET_SECURITY_LOG: '1', PF_TEST_NO_COOLDOWNS: '1', TOKENBLOX_SANDBOX: '1', TESTPAY_WEBHOOK_SECRET: TESTPAY, PAYOUT_TICK_MS: '1000', PUBLIC_URL: 'http://127.0.0.1:' + PORT, PLISIO_SECRET_KEY: SECRET, PLISIO_PUBLIC: '1', PLISIO_API_BASE: 'http://127.0.0.1:' + apiServer.address().port + '/api/v1', PAYOUTS_MANUAL_USDT: '1', ETH_RPC_URL: ETH_RPC, PAYOUT_FROM_ADDRESS: PAYOUT_WALLET } });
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
  // A Plisio checkout from the order page: the server makes the invoice (on a GET) and sends the
  // browser to Plisio's page; then Plisio confirms (API status + signed callback).
  async function checkout(who, location) {
    const id = (location.match(/ord_[a-f0-9]{16}/) || [])[0];
    assert.ok(id, 'order page: ' + location);
    const pay = await get(who, '/wallet/orders/' + id + '/pay');
    eq([pay.status, /^https:\/\/plisio\.net\/invoice\//.test(pay.location)], [303, true], 'sent to the Plisio invoice: ' + pay.status + ' ' + pay.location + ' ' + msgOf(pay));
    return id;
  }
  async function plisioPays(id, amount = null, status = 'completed') {
    const o = orderIn(live(), id);
    api.ops.get(o.plisio.txnId).status = status;
    const body = signed(callbackFor(o, status, amount || o.plisio.invoiceTotalSum));
    const r = await request('POST', '/api/payments/webhook/plisio?json=true', { raw: body, headers: { 'content-type': 'application/json' } });
    eq(r.status, 200, 'callback accepted: ' + r.body);
    return body;
  }
  const buy = async (who, pkg = 'pkg_50') => {
    const r = await post(who, '/wallet/buy', { packageId: pkg, kind: 'tokens', provider: 'plisio:USDT', acceptTerms: '1' });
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
      ok(/value="plisio:USDT"/.test(w.body) && /value="plisio:BTC"/.test(w.body), 'players see BTC and USDT');
      ok(!/owner live test/.test(w.body), 'no owner-test wording for players');
    }
    // B1. The owner pays $1,000 of business money in through Plisio; it settles.
    {
      await ownerCode();
      const fin = await get('owner', '/admin/finance');
      ok(/name="provider"[^>]*>[\s\S]*?value="plisio:USDT"/.test(fin.body), 'Admin → Finance offers a Plisio business deposit');
      const r = await post('owner', '/admin/finance/capital', { amount: '1000', provider: 'plisio:USDT' });
      const id = await checkout('owner', r.location);
      api.balances.USDT = '1000.500000';
      await plisioPays(id);
      await waitFor(() => Boolean(orderIn(live(), id)?.settledAt), 20000, 'deposit captured and settled');
      const d = live();
      eq(sjournal.balance(d, 'equity:owner_capital'), -100000, '$1,000 owner capital');
      ok(seconomy.position(d).available > 0, 'business funds available');
    }
    // B2. Four players buy 50 Tokens each (instant: business funds cover them). A repeated
    // callback and an underpaid order change nothing.
    const bought = {};
    for (const who of ['alpha', 'bravo', 'charlie', 'delta']) { bought[who] = await buy(who); await plisioPays(bought[who]); }
    await waitFor(() => ['alpha', 'bravo', 'charlie', 'delta'].every((k) => pools(live(), k).funded === 5000), 20000, 'Tokens credited');
    {
      const o = orderIn(live(), bought.alpha);
      const again = signed(callbackFor(o, 'completed', o.plisio.invoiceTotalSum));
      const r = await request('POST', '/api/payments/webhook/plisio?json=true', { raw: again, headers: { 'content-type': 'application/json' } });
      eq(r.status, 200, 'a repeated callback is answered');
      eq(live().finance.providerNotices.filter((n) => n.txid === o.plisio.txnId && n.status === 'completed').length, 1, 'and recognised: recorded once');
      const under = await buy('delta');
      await plisioPays(under, '20.000000');
      await new Promise((r2) => setTimeout(r2, 3000));
      const d = live();
      eq([orderIn(d, under).status, pools(d, 'delta').funded], ['created', 5000], 'underpaid: no Tokens');
      ok(/Underpaid/.test(orderIn(d, under).plisio.review || ''), 'underpaid order flagged for the owner');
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
      ok(/Started|started/.test(msgOf(await post('owner', '/admin/finance/payouts/' + wd.id + '/start', {}))), 'owner starts the payout');
      ok(/no longer be cancelled/.test(msgOf(await post('alpha', '/wallet/withdrawals/' + wd.id + '/cancel', {}))), 'the player can no longer cancel it');
      const hash = '0x' + crypto.randomBytes(32).toString('hex');
      ok(/Transaction recorded/.test(msgOf(await post('owner', '/admin/finance/payouts/' + wd.id + '/confirm', { txHash: hash, amountUsdt: '17.00', networkFee: '0.85' }))), 'owner records the transaction hash');
      await new Promise((r) => setTimeout(r, 2500));
      eq([live().finance.withdrawals.find((x) => x.id === wd.id).status, live().finance.withdrawals.find((x) => x.id === wd.id).payoutRef], ['processing', undefined], 'a hash that is not on Ethereum pays nothing');
      ok(/checking on Ethereum/.test((await get('owner', '/admin/finance')).body), 'Admin → Finance shows the payout being checked on Ethereum');
      node.addTx(hash, { to: ADDR, cents: 1700, block: 995 });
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
      eq((d2.auditLog || []).filter((e) => e.targetId === wd.id && /^withdrawal_manual_/.test(e.action)).map((e) => e.action).sort(), ['withdrawal_manual_claimed', 'withdrawal_manual_started', 'withdrawal_manual_verified'], 'started, claimed and verified are audited');
      sbooks(d2, 'Part B');
      ok(seconomy.position(d2).healthy, 'reserves still healthy');
    }
    eq(serverErrors, [], 'no server errors');
  } finally {
    await stop();
    apiServer.close();
    node.server.close();
  }
}
