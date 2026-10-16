'use strict';
// Finance core review (October 2026), in memory (routes are called in-process with a fake request;
// no server, no network: every balance reader gets a fake fetch, nothing touches data/db.json):
//   A. FIN-1 readers: nothing is read unless it is set up; USDT (every node, lowest answer,
//      mainnet only) and Bitcoin (confirmed coins, lower price) readings of the payout wallets and
//      NOWPayments' payout wallets, less money owed back to payers; errors never show a key.
//   B. FIN-1 status: real balances can only lower available business funds, never raise them; an
//      unverified, failed or stale reading changes nothing; a verified shortfall stops new
//      obligations (grants, cash entries) but never withdrawals; the owner is alerted once.
//   C. FIN-2 wind-down: owner + two-step code + reason; every new match, purchase and funded promise
//      is refused; exits stay open under every lever that closes new activity; only the emergency
//      pause or a critical integrity issue closes them; running matches settle and refund.
//   D. FIN-2 the "Stop Token sales" switch works while real money is on.
//   E. FIN-3 per-player claims, the claims CSV, the reconciliation and the pooled-account checks.
// Each part runs on its own and every failing part is listed.
//
//   node scripts/fx-finance-smoke.js
const assert = require('node:assert/strict');
const crypto = require('crypto');

process.env.LEDGER_SECRET = process.env.LEDGER_SECRET || 'fx-finance-ledger-key-0123456789abcdef';
process.env.PF_QUIET_SECURITY_LOG = '1';
process.env.TESTPAY_WEBHOOK_SECRET = 'fx-finance-testpay-secret-0123456789';
const LIVE_KEYS = ['NOWPAYMENTS_API_KEY', 'NOWPAYMENTS_IPN_SECRET', 'PUBLIC_URL', 'NOWPAYMENTS_PUBLIC', 'NOWPAYMENTS_OWNER_TEST', 'NOWPAYMENTS_API_BASE', 'NOWPAYMENTS_USDT_ADDRESS', 'NOWPAYMENTS_BTC_ADDRESS', 'PAYOUTS_MANUAL_USDT', 'ETH_RPC_URL', 'ETH_RPC_URL_2', 'PAYOUT_FROM_ADDRESS', 'PAYOUTS_MANUAL_BTC', 'BTC_API_URL', 'BTC_API_URL_2', 'PAYOUT_BTC_FROM_ADDRESSES', 'BTC_PRICE_TEST_BASE', 'BTC_PRICE_SOURCES', 'CF_EDGE_SECRET', 'RESERVE_USDT_ADDRESSES', 'RESERVE_BTC_ADDRESSES'];
for (const k of ['NODE_ENV', 'TOKENBLOX_SANDBOX', 'PRIVATEFRONTIER_URL', ...LIVE_KEYS]) delete process.env[k];
const NP_KEY = 'fx-finance-nowpayments-key-0123456789';
const NP_USDT = '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359';
const NP_BTC = '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa';
const PAYOUT_WALLET = '0x52908400098527886E0F7030069857D2E4169EE7';
const BTC_WALLET = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq';
const EDGE_SECRET = 'fx-finance-edge-secret-0123456789';
// Local stand-ins only (port 9 is never contacted: every reader here gets the fake fetch below).
const LIVE = { NOWPAYMENTS_API_KEY: NP_KEY, NOWPAYMENTS_IPN_SECRET: 'fx-finance-ipn-secret-0123456789', PUBLIC_URL: 'http://localhost:3000', NOWPAYMENTS_PUBLIC: '1', NOWPAYMENTS_OWNER_TEST: '1', NOWPAYMENTS_API_BASE: 'http://127.0.0.1:9/nowpayments', NOWPAYMENTS_USDT_ADDRESS: NP_USDT, NOWPAYMENTS_BTC_ADDRESS: NP_BTC, PAYOUTS_MANUAL_USDT: '1', ETH_RPC_URL: 'http://127.0.0.1:9/eth', PAYOUT_FROM_ADDRESS: PAYOUT_WALLET, PAYOUTS_MANUAL_BTC: '1', BTC_API_URL: 'http://127.0.0.1:9/btca', BTC_API_URL_2: 'http://127.0.0.1:9/btcb', PAYOUT_BTC_FROM_ADDRESSES: BTC_WALLET, BTC_PRICE_TEST_BASE: 'http://127.0.0.1:9/price', CF_EDGE_SECRET: EDGE_SECRET };
const goLive = () => Object.assign(process.env, LIVE);
const goOffline = () => { for (const k of LIVE_KEYS) delete process.env[k]; };

const store = require('../lib/store');
const journal = require('../lib/journal');
const economy = require('../lib/economy');
const cash = require('../lib/cash');
const terms = require('../lib/terms');
const fa = require('../lib/financeAdmin');
const mfa = require('../lib/mfa');
const roles = require('../lib/roles');
const v9 = require('../lib/v9');
const payments = require('../lib/payments');
const np = require('../lib/nowpayments');
const usdtCheck = require('../lib/usdtCheck');
const btcCheck = require('../lib/btcCheck');
const btcPayout = require('../lib/btcPayout');
const security = require('../lib/security');
const giftcards = require('../lib/giftcards');
const giveaways = require('../lib/giveaways');
const tournaments = require('../lib/tournaments');
const adjustments = require('../lib/adjustments');
const analytics = require('../lib/analytics');
const financeStore = require('../lib/financeStore');
const finance = require('../lib/finance');
const disputes = require('../lib/disputes');
const { _test } = v9;
let holdings = null; try { holdings = require('../lib/holdings'); } catch {}
const needHoldings = () => { assert.ok(holdings, 'lib/holdings.js exists'); return holdings; };
// Finance storage "in sync" for the launch checklist (as scripts/launch-smoke.js does).
financeStore.status = () => ({ enabled: true, ok: true });

let checks = 0;
const failed = [];
const ok = (c, m) => { assert.ok(c, m); checks++; };
const eq = (a, b, m) => { assert.deepEqual(a, b, m); checks++; };
const DAY = 86400000, MIN = 60000;
async function step(name, fn) {
  try { await fn(); console.log('  ok  ' + name); } catch (e) { failed.push(name); console.log('  FAIL ' + name + '\n       ' + String(e && e.message || e).split('\n')[0]); }
}
const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();
const person = (n, username, extra = {}) => ({ id: 'usr_00000000000000' + String(n).padStart(2, '0'), username, displayName: username, discordId: '96000000000000' + String(n).padStart(4, '0'), accountStanding: 'good', platformPreference: 'both', mainRegion: 'EU', acceptableRegions: [], connections: {}, streamerMode: {}, notificationPreferences: {}, onboarding: { completedAt: iso(30 * DAY) }, createdAt: iso(40 * DAY), ...extra });
const OWNER = person(1, 'Boss', { isAdmin: true, staffRole: 'owner' });
const ADMIN = person(2, 'Stafford', { isAdmin: true, staffRole: 'admin' });
const PLAYERS = ['Alpha', 'Bravo', 'Charlie', 'Delta'].map((n, i) => person(11 + i, n, { residency: { code: 'US' } }));
const [ALPHA, BRAVO, CHARLIE, DELTA] = PLAYERS;
const ADDR = '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed';
const EDGE = { headers: { 'x-tokenblox-edge': EDGE_SECRET, 'cf-ipcountry': 'US' }, socket: {} };
const U = (db, p) => db.users.find((u) => u.id === p.id);
const usd = (c) => '$' + (c / 100).toFixed(2);
const post = (db, lines, kind = 'test_setup') => journal.post(db, { kind, idemKey: 'test:' + crypto.randomBytes(6).toString('hex'), refs: {}, lines });

// A production-like world (no sandbox): live NOWPayments, manual USDT and BTC payouts, the owner with
// two-step codes, US allows cash play, real money on. `capital` is settled business money (from
// NOWPayments, in TokenBlox's wallets); `cashOf` gives players released Real Money (also settled).
function prodWorld({ capital = 100000, cashOf = {} } = {}) {
  goLive();
  const db = store.defaultDb();
  db.users = [OWNER, ADMIN, ...PLAYERS].map((u) => structuredClone(u));
  store.normalizeDb(db);
  db.settings.finance = { ...(db.settings.finance || {}), realMoneyEnabled: true, packages: [{ id: 'pkg_10', priceCents: 1000, tokens: 1000, bonusTokens: 0, active: true }] };
  db.settings.countries = { byCountry: { US: { cash_match: true, withdrawal: true, token_purchase: true } } };
  economy.ensureLegacyBaseline(db);
  const o = U(db, OWNER), setup = mfa.beginSetup(o);
  assert.ok(!mfa.confirmSetup(o, mfa.codeAt(setup.secret, mfa.stepAt())).error);
  post(db, [{ account: 'provider:nowpayments:settled', currency: 'USD', amount: capital }, { account: 'equity:owner_capital', currency: 'USD', amount: -capital }]);
  for (const [uid, cents] of Object.entries(cashOf)) post(db, [{ account: 'provider:nowpayments:settled', currency: 'USD', amount: cents }, { account: 'player:' + uid + ':cash:available', currency: 'USD', amount: -cents }]);
  for (const p of PLAYERS) {
    const u = U(db, p);
    terms.accept(db, u, 'withdrawals', null); terms.accept(db, u, 'cash', null);
    assert.ok(cash.setPayoutDestination(db, u, { provider: 'manual_usdt', label: 'USDT', account: ADDR }).ok);
  }
  return db;
}
function withCode(db, p) {
  const u = U(db, p);
  if (!mfa.enabled(u)) { const setup = mfa.beginSetup(u); assert.ok(!mfa.confirmSetup(u, mfa.codeAt(setup.secret, mfa.stepAt())).error); }
  return { user: u, session: { userId: u.id, mfaAt: new Date().toISOString() } };
}
// Calls a route module in-process. auth: { user, session } or null.
async function call(mod, db, auth, method, pathname, body = {}) {
  const out = {};
  const res = { writeHead(st, h) { out.status = st; out.headers = h; }, end() {}, setHeader() {} };
  const can = (key) => auth && roles.can(db, auth.user, key);
  const ctx = {
    req: { method, headers: {}, socket: {} }, res, url: new URL('http://x' + pathname), pathname, db,
    saveDb() {}, send(r, status, b) { out.status = status; out.body = String(b); }, sendJson(r, status, b) { out.status = status; out.json = b; },
    redirect(r, loc) { out.status = 303; out.location = loc; out.msg = decodeURIComponent((String(loc).match(/msg=([^&#]*)/) || [])[1] || ''); },
    parseBody: async () => body, parseCookies: () => ({}),
    requireUser: () => auth || (out.status = 401, null),
    requireAdmin: () => (auth && auth.user.isAdmin ? auth : (out.status = 403, null)),
    requirePermission: (rq, rs, d, key) => (can(key) ? auth : (out.status = 403, null)),
    requireView: (rq, rs, d, key) => (auth && roles.canView(d, auth.user, key) ? auth : (out.status = 403, null)),
    botApiAuthorized: () => false, audit: store.audit, logEvent: security.logEvent
  };
  await mod.handle(ctx);
  return out;
}
const financeRoutes = require('../lib/financeRoutes');

// A fake network for the balance readers: two Ethereum nodes, two Esplora APIs and two BTC
// price tickers, all answered here. `calls` lists every request.
function fakeNet(conf) {
  const calls = [];
  const reply = (obj, status = 200) => ({ ok: status < 400, status, json: async () => obj, text: async () => JSON.stringify(obj) });
  const fetchImpl = async (url, opts = {}) => {
    calls.push(String(url));
    const u = new URL(url);
    if (u.pathname.startsWith('/eth')) {
      if (conf.ethDown) throw new Error('connect ECONNREFUSED ' + url + ' key=' + NP_KEY);
      const { method, params, id } = JSON.parse(opts.body);
      const node = u.pathname === '/eth2' ? 1 : 0;
      calls.push('eth' + node + ':' + method + ':' + JSON.stringify(params));
      const result = method === 'eth_chainId' ? (conf.chainId || '0x1') : method === 'eth_blockNumber' ? '0x1000' : method === 'eth_call' ? '0x' + BigInt(conf.usdtUnits[node]).toString(16).padStart(64, '0') : null;
      return reply({ jsonrpc: '2.0', id, result });
    }
    if (u.pathname.startsWith('/btca') || u.pathname.startsWith('/btcb')) return reply(conf.utxos);
    if (u.pathname === '/price/coinbase') return reply({ data: { currency: 'USD', amount: conf.coinbase } });
    if (u.pathname === '/price/kraken') return reply({ error: [], result: { XXBTZUSD: { c: [conf.kraken] } } });
    throw new Error('unexpected request ' + url);
  };
  return { fetchImpl, calls };
}
const reading = (db, minsAgo, usdtCents, btcCents) => {
  const at = iso(minsAgo * MIN);
  const src = (key, v) => (v === null ? { key, ok: false, cents: null, at, error: 'down' } : { key, ok: true, cents: v, at });
  fa.ensure(db).holdings = { at, sources: [src('usdt_wallets', usdtCents), src('btc_wallets', btcCents)].filter((s) => s.cents !== undefined) };
};

(async () => {
  console.log('A. FIN-1 balance readers');
  await step('A1 nothing set up: no reading and no request', async () => {
    goOffline();
    const h = needHoldings(), net = fakeNet({});
    const db = store.defaultDb(); store.normalizeDb(db);
    eq(h.sources(), [], 'no source is set up');
    eq(await h.check(() => db, () => {}, { fetchImpl: net.fetchImpl }), null, 'check does nothing');
    eq(net.calls.length, 0, 'not a single request');
    eq(economy.position(db).verified.state, 'unverified', 'the state is unverified');
  });
  await step('A2 USDT reader: lowest node answer, mainnet only, 12 confirmations back', async () => {
    goLive();
    const net = fakeNet({ usdtUnits: [1234567890, 1234567890] });
    ok(typeof usdtCheck.usdtBalance === 'function', 'usdtBalance exists');
    eq(await usdtCheck.usdtBalance(PAYOUT_WALLET, ['http://127.0.0.1:9/eth'], { fetchImpl: net.fetchImpl }), 1234567890n, '1,234,567,890 units read');
    ok(net.calls.some((c) => /eth_call/.test(c) && /0xff5/.test(c) && c.includes('70a08231' + '0'.repeat(24) + PAYOUT_WALLET.slice(2).toLowerCase())), 'balanceOf(payout wallet) at latest − 11');
    const two = fakeNet({ usdtUnits: [1234567890, 1000000000] });
    eq(await usdtCheck.usdtBalance(PAYOUT_WALLET, ['http://127.0.0.1:9/eth', 'http://127.0.0.1:9/eth2'], { fetchImpl: two.fetchImpl }), 1000000000n, 'two nodes: the lower answer counts');
    const goerli = fakeNet({ usdtUnits: [5, 5], chainId: '0x5' });
    await assert.rejects(usdtCheck.usdtBalance(PAYOUT_WALLET, ['http://127.0.0.1:9/eth'], { fetchImpl: goerli.fetchImpl }), /mainnet/); checks++;
  });
  await step('A3 Bitcoin reader: confirmed coins only, both APIs', async () => {
    goLive();
    const net = fakeNet({ utxos: [{ value: 150000, status: { confirmed: true } }, { value: 50000, status: { confirmed: false } }] });
    ok(typeof btcCheck.confirmedSats === 'function', 'confirmedSats exists');
    eq(await btcCheck.confirmedSats([BTC_WALLET], { fetchImpl: net.fetchImpl }), 150000, '150,000 confirmed sats');
    ok(net.calls.some((c) => c.includes('/btca/address/' + BTC_WALLET + '/utxo')) && net.calls.some((c) => c.includes('/btcb/address/')), 'both APIs were asked');
  });
  await step('A4 check(): both wallets read (the payout wallets and NOWPayments\' payout wallets), stored once, not again within 10 minutes; money owed back to payers not counted', async () => {
    goLive();
    const h = needHoldings();
    const db = prodWorld();
    const conf = { usdtUnits: [400000000, 400000000], utxos: [{ value: 150000, status: { confirmed: true } }, { value: 50000, status: { confirmed: false } }], coinbase: '60000.00', kraken: '60100.00' };
    const net = fakeNet(conf);
    btcCheck.setPriceForTests(null);
    const nowMs = Date.now();
    eq(h.sources(), ['usdt_wallets', 'btc_wallets'], 'Plisio is no longer a source');
    const out = await h.check(() => db, () => {}, { nowMs, fetchImpl: net.fetchImpl });
    const by = Object.fromEntries((out?.sources || []).map((s) => [s.key, s]));
    eq(Object.keys(by).sort(), ['btc_wallets', 'usdt_wallets'], 'two sources stored');
    ok(net.calls.some((c) => c.includes(NP_USDT.slice(2).toLowerCase())) && net.calls.some((c) => c.includes('/address/' + NP_BTC + '/utxo')), 'NOWPayments\' payout wallets are read too');
    eq([by.usdt_wallets.cents, by.btc_wallets.cents], [80000, 18000], 'USDT $800 ($400 in each of two wallets), BTC $180 (2 × 150,000 sats at the lower price $60,000)');
    ok(/60000\.00\/BTC/.test(by.btc_wallets.detail) || /\$60000\.00/.test(by.btc_wallets.detail), 'the BTC price used is shown');
    eq(db.finance.holdingsLog.length, 1, 'one log line for the reading');
    const n = net.calls.length;
    await h.check(() => db, () => {}, { nowMs: nowMs + 5 * MIN, fetchImpl: net.fetchImpl });
    eq(net.calls.length, n, 'a second run within 10 minutes makes no request');
    // Money owed back to NOWPayments payers sits in the wallet but is not TokenBlox's.
    (db.finance.orders = db.finance.orders || []).push({ id: 'ord_00000000000000f1', userId: ALPHA.id, provider: 'nowpayments', kind: 'tokens', status: 'failed', cryptoCoin: 'USDT', totalCents: 4000, createdAt: iso(DAY), nowpayments: { invoiceId: '4500000001', owedBack: [{ id: 'owe_00000000000000f1', paymentId: '6000000001', coin: 'USDT', amount: '40', kind: 'partial', status: 'open', recordedAt: iso(DAY) }] } });
    const again = await h.check(() => db, () => {}, { nowMs: nowMs + 11 * MIN, fetchImpl: net.fetchImpl });
    eq(again.sources.find((s) => s.key === 'usdt_wallets').cents, 76000, 'USDT reading less $40 owed back to payers');
    // A node down: unverified, and the error never shows the key or the address.
    conf.ethDown = true;
    const down = await h.check(() => db, () => {}, { nowMs: nowMs + 33 * MIN, fetchImpl: net.fetchImpl });
    const p = down.sources.find((s) => s.key === 'usdt_wallets');
    ok(!p.ok && p.error && !p.error.includes(NP_KEY) && !/127\.0\.0\.1/.test(p.error), 'a failing node gives ok:false without the key or URL: ' + p.error);
    eq(economy.position(db, nowMs + 33 * MIN).verified.state, 'unverified', 'a failed source leaves the state unverified');
    // An invalid optional watch-only address fails its source instead of being skipped.
    process.env.RESERVE_USDT_ADDRESSES = '0x1234';
    conf.ethDown = false;
    const badAddr = await h.check(() => db, () => {}, { nowMs: nowMs + 44 * MIN, fetchImpl: net.fetchImpl });
    delete process.env.RESERVE_USDT_ADDRESSES;
    ok(!badAddr.sources.find((s) => s.key === 'usdt_wallets').ok, 'an invalid RESERVE_USDT_ADDRESSES fails the USDT source');
    process.env.NOWPAYMENTS_USDT_ADDRESS = '0x1234';
    const badNp = await h.check(() => db, () => {}, { nowMs: nowMs + 55 * MIN, fetchImpl: net.fetchImpl });
    process.env.NOWPAYMENTS_USDT_ADDRESS = NP_USDT;
    ok(!badNp.sources.find((s) => s.key === 'usdt_wallets').ok, 'an invalid NOWPAYMENTS_USDT_ADDRESS fails the USDT source too');
  });
  await step('A5 a Bitcoin payout waiting for confirmation: the Bitcoin reading is unverified, never a shortfall', async () => {
    goLive();
    const h = needHoldings();
    btcCheck.setPriceForTests(null);
    // The wallet reads low (its change is unconfirmed): USDT $500 ($250 in each wallet) + BTC $12 is below what is owed.
    const conf = { usdtUnits: [250000000, 250000000], utxos: [{ value: 10000, status: { confirmed: true } }], coinbase: '60000.00', kraken: '60100.00' };
    const run = async (inFlight) => {
      const db = prodWorld({ capital: 50000, cashOf: { [CHARLIE.id]: 50000 } });
      const f = fa.ensure(db); f.withdrawals = Array.isArray(f.withdrawals) ? f.withdrawals : [];
      if (inFlight) f.withdrawals.push({ id: 'wd_btc_in_flight', userId: CHARLIE.id, amountCents: 2000, payoutProvider: 'manual_btc', status: 'processing', createdAt: iso(MIN) });
      const nowMs = Date.now();
      const out = await h.check(() => db, () => {}, { nowMs, fetchImpl: fakeNet(conf).fetchImpl });
      return { db, nowMs, btc: out.sources.find((s) => s.key === 'btc_wallets') };
    };
    const plain = await run(false);
    eq([plain.btc.ok, plain.btc.cents], [true, 1200], 'no payout in flight: the BTC reading is used ($12)');
    eq(h.status(plain.db, economy.position(plain.db, plain.nowMs), plain.nowMs).state, 'short', 'and the low reading is a shortfall');
    const busy = await run(true);
    ok(!busy.btc.ok && busy.btc.cents === null && /waiting for confirmation/.test(busy.btc.error || ''), 'a manual_btc payout in processing: stored as not read: ' + busy.btc.error);
    eq(h.status(busy.db, economy.position(busy.db, busy.nowMs), busy.nowMs).state, 'unverified', 'unverified, not short (no false shortfall alarm)');
    eq(economy.position(busy.db, busy.nowMs).verified.state, 'unverified', 'the position says the same');
  });

  console.log('B. FIN-1 real balances against the books');
  await step('B1 position(): a reading can only lower available funds', async () => {
    // Book: $1,000 settled, $500 owed (required $600), $40 of a NOWPayments payment credited, not settled.
    const db = prodWorld({ capital: 50000, cashOf: { [CHARLIE.id]: 50000 } });
    post(db, [{ account: 'provider:nowpayments:clearing', currency: 'USD', amount: 4000 }, { account: 'equity:owner_capital', currency: 'USD', amount: -4000 }]);
    const pos = () => economy.position(db);
    let p = pos();
    eq([p.settled, p.required, p.available, p.verified.state], [100000, 60000, 40000, 'unverified'], 'no reading: $400 available, as before');
    reading(db, 5, 84000, 20000); p = pos();
    eq([p.verified.state, p.verified.cents, p.available], ['verified', 100000, 40000], 'USDT $840 + BTC $200 (less $40 not settled yet) = $1,000: verified, $400');
    reading(db, 5, 64000, 0); p = pos();
    eq([p.verified.state, p.verified.cents, p.available, p.verified.notWatched], ['verified', 60000, 0, 40000], 'owner spent $400: verified $600, $0 available, $400 not in watched balances');
    ok(/Not enough available business funds/.test(economy.fundingProblem(db, 1000)), 'fundingProblem refuses $10 (today it said OK)');
    reading(db, 5, 60000, 0); p = pos();
    eq([p.verified.state, p.verified.cents, p.available, p.verified.shortfall], ['short', 56000, 0, 4000], 'USDT $600, less $40 not settled: short by $40');
    ok(p.healthy === true, 'the book figures (healthy) are unchanged');
    reading(db, 5, null, 44000); p = pos();
    eq([p.verified.state, p.verified.cents, p.available], ['unverified', 40000, 40000], 'USDT failed: partial $400 shown, not used');
    reading(db, 45, 64000, 0); p = pos();
    eq([p.verified.state, p.available], ['unverified', 40000], 'a 45-minute-old reading is stale: book figures');
    reading(db, 5, 154000, 0); p = pos();
    eq([p.verified.state, p.verified.cents, p.available], ['verified', 150000, 40000], '$1,500 read: never above the books ($400)');
  });
  await step('B2 a verified shortfall stops new obligations, never withdrawals; one alert', async () => {
    const db = prodWorld({ capital: 50000, cashOf: { [CHARLIE.id]: 50000 } });
    post(db, [{ account: 'provider:nowpayments:clearing', currency: 'USD', amount: 4000 }, { account: 'equity:owner_capital', currency: 'USD', amount: -4000 }]);
    ok(fa.realMoneyActive(db), 'real money is on (book reserves healthy)');
    ok(cash.reserveWatch(db) !== undefined && !(db.securityEvents || []).some((e) => /finance_(verified_short|holdings_unverified)/.test(e.type)), 'first observation (unverified) is silent');
    reading(db, 5, 60000, 0);
    eq(economy.position(db).verified.state, 'short', 'short');
    eq(cash.stakeProblem(db, U(db, ALPHA), 500, { req: EDGE }), 'Cash-prize matches are temporarily unavailable. Your balance is safe; try again later.', 'new cash stakes are refused (players are not told why)');
    eq(cash.withdrawalProblem(db, U(db, CHARLIE), 2000, { req: EDGE }), '', 'a $20 withdrawal is still allowed');
    ok(/Not enough available business funds/.test(fa.grant(db, U(db, OWNER), { kind: 'funded_tokens', recipientId: ALPHA.id, amount: 1, reason: 'test grant short' }).error || ''), 'a 1 Token grant is refused');
    cash.reserveWatch(db);
    const ev = () => (db.securityEvents || []).filter((e) => e.type === 'finance_verified_short');
    eq([ev().length, ev()[0]?.severity, ev()[0]?.count], [1, 'critical', 1], 'one critical finance_verified_short event');
    ok(db.notifications.some((n) => n.userId === OWNER.id && n.title === 'Real balances are short'), 'the owner is told');
    cash.reserveWatch(db);
    eq([ev().length, ev()[0]?.count], [1, 1], 'nothing new on the next tick');
    reading(db, 1, 84000, 20000);
    cash.reserveWatch(db);
    ok(db.notifications.some((n) => n.userId === OWNER.id && n.title === 'Balances verified again'), '"verified again" once the reading recovers');
    eq(cash.stakeProblem(db, U(db, ALPHA), 500, { req: EDGE }), 'You need $5.00 of Real Money or available Tokens. Pending, legacy and promotional Tokens can’t be used in cash-prize matches.', 'stakes are checked as usual again');
  });

  console.log('C. FIN-2 wind-down');
  const cashOf = Object.fromEntries(PLAYERS.map((p) => [p.id, 10000]));
  await step('C1 switching it on: owner, fresh two-step code, reason, audited', async () => {
    const db = prodWorld({ cashOf });
    ok(typeof fa.setWindDown === 'function', 'setWindDown exists');
    ok(/reason/.test(fa.setWindDown(db, U(db, OWNER), true, 'x').error || ''), 'a reason is needed');
    ok(/owner/.test(fa.setWindDown(db, U(db, ADMIN), true, 'Closing the site').error || ''), 'only the owner');
    const noCode = await call(financeRoutes, db, { user: U(db, OWNER), session: {} }, 'POST', '/admin/finance/wind-down', { on: '1', reason: 'Closing the site' });
    eq(noCode.msg, 'Enter your two-step code first.', 'the route needs a fresh code');
    const staff = await call(financeRoutes, db, withCode(db, ADMIN), 'POST', '/admin/finance/wind-down', { on: '1', reason: 'Closing the site' });
    ok(staff.status === 403 || /Only the owner/.test(staff.msg || ''), 'staff are refused');
    ok(!fa.windDownOn(db), 'still off');
    const on = await call(financeRoutes, db, withCode(db, OWNER), 'POST', '/admin/finance/wind-down', { on: '1', reason: 'Closing the site' });
    ok(/Wind-down started/.test(on.msg) && fa.windDownOn(db) && db.settings.finance.windDownSince, 'on: ' + on.msg);
    const a = db.auditLog.filter((e) => e.action === 'finance_wind_down_on').pop();
    ok(a && a.reason === 'Closing the site' && a.actorUserId === OWNER.id && a.after.windDown === true, 'audited with the reason');
    ok((db.securityEvents || []).some((e) => e.type === 'finance_wind_down' && e.severity === 'high'), 'security event');
  });
  await step('C2 normal mode is unchanged; exits stay open under every lever during the wind-down', async () => {
    const db = prodWorld({ cashOf });
    eq(cash.exitOpen(db), cash.open(db), 'wind-down off: exits are exactly open()');
    ok(fa.tokenSalesActive(db) && cash.open(db).ok, 'baseline: real money and Token sales on');
    // Without the wind-down, each lever closes withdrawals (unchanged).
    db.settings.finance.realMoneyEnabled = false;
    eq(cash.withdrawalProblem(db, U(db, ALPHA), 2000, { req: EDGE }), 'Real money is not available.', 'normal mode: the real-money switch still closes withdrawals');
    db.settings.finance.realMoneyEnabled = true;
    assert.ok(fa.setWindDown(db, U(db, OWNER), true, 'Closing the site').ok);
    const levers = [
      ['cash play blocked in every country', () => { db.settings.countries.byCountry.US.cash_match = false; }, () => { db.settings.countries.byCountry.US.cash_match = true; }],
      ['NOWPAYMENTS_PUBLIC=0', () => { process.env.NOWPAYMENTS_PUBLIC = '0'; }, () => { process.env.NOWPAYMENTS_PUBLIC = '1'; }],
      ['real money switched off', () => { db.settings.finance.realMoneyEnabled = false; }, () => { db.settings.finance.realMoneyEnabled = true; }],
      ['reserves short', () => { post(db, [{ account: 'expense:test_loss', currency: 'USD', amount: 130000 }, { account: 'provider:nowpayments:settled', currency: 'USD', amount: -130000 }]); }, () => { post(db, [{ account: 'provider:nowpayments:settled', currency: 'USD', amount: 130000 }, { account: 'equity:owner_capital', currency: 'USD', amount: -130000 }]); }]
    ];
    let first = true;
    for (const [i, [label, set, unset]] of levers.entries()) {
      set();
      const p = PLAYERS[i];
      ok(cash.open(db).error, label + ': new activity is closed (open())');
      ok(cash.exitOpen(db).ok, label + ': exits stay open');
      const r = cash.requestWithdrawal(db, U(db, p), 2000, { req: EDGE });
      ok(r.ok && r.withdrawal.status === 'approved', label + ': a $20 withdrawal is requested: ' + JSON.stringify(r.error || ''));
      // The Bitcoin payout step gets past the open check (it then stops at the address: this is a USDT withdrawal).
      const b = btcPayout.start(db, U(db, OWNER), r.withdrawal.id);
      ok(/Bitcoin address changed or is missing/.test(b.error || ''), label + ': a Bitcoin payout passes the open check: ' + b.error);
      const started = cash.startManualPayout(db, U(db, OWNER), r.withdrawal.id);
      if (first) ok(started.ok && r.withdrawal.status === 'processing', label + ': the owner starts the USDT payout: ' + JSON.stringify(started.error || ''));
      else ok(/Another manual payout/.test(started.error || ''), label + ': the payout reaches the payout checks: ' + started.error);
      first = false;
      unset();
    }
    db.settings.finance.emergencyPause = true;
    eq(cash.exitOpen(db).error, 'Real-money activity is paused.', 'the emergency pause closes exits');
    eq(cash.withdrawalProblem(db, U(db, BRAVO), 2000, { req: EDGE }), 'Real-money activity is paused.', 'and withdrawal requests');
    db.settings.finance.emergencyPause = false;
    db.securityState = { lastIssues: [{ key: 'x', severity: 'critical' }] };
    eq([cash.exitOpen(db).error, cash.exitOpen(db).reason], ['Real Money is temporarily unavailable. Your balance is safe; try again later.', 'integrity'], 'a critical integrity issue closes exits (the reason is for Admin only)');
    db.securityState = { lastIssues: [{ key: 'escrow_mismatch:x', severity: 'high' }] };
    ok(cash.exitOpen(db).ok, 'a high issue does not');
  });
  await step('C3 every new match is refused; running matches settle and refund', async () => {
    const db = prodWorld({ cashOf });
    const owner = U(db, OWNER), A = U(db, ALPHA), B = U(db, BRAVO), C = U(db, CHARLIE), D = U(db, DELTA);
    const make = (u, extra) => _test.createMatch(db, u, { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, ...extra }, { testCash: true });
    const waiting = make(A, { prizeType: 'cash', cashEntryDollars: '5', stakeSource: 'cash' }).match;
    ok(waiting && waiting.status === 'waiting', 'a waiting cash match from before the wind-down');
    const running = make(C, { prizeType: 'cash', cashEntryDollars: '5', stakeSource: 'cash' }).match;
    running.joinerId = D.id; running.joinerPlayerIds = [D.id]; running.status = 'active';
    assert.ok(cash.lockStake(db, running, D, 500, { testOverride: true, source: 'cash' }).ok);
    const free = make(B, { entryPreset: 'free', prizeType: 'free' });
    ok(free.match, 'baseline: a free match can be created');
    const old = { id: 'mat_' + crypto.randomBytes(8).toString('hex'), status: 'settled', settledAt: new Date().toISOString(), free: true, mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, entryCents: 0, creatorId: A.id, joinerId: B.id, creatorPlayerIds: [A.id], joinerPlayerIds: [B.id], createdAt: iso(MIN) };
    db.matches.push(old);
    const offer = { id: 'mof_' + crypto.randomBytes(8).toString('hex'), sourceMatchId: old.id, type: 'rematch', fromUserId: A.id, toUserId: B.id, entryCents: 0, status: 'pending', createdAt: iso(MIN), expiresAt: new Date(Date.now() + 10 * MIN).toISOString() };
    db.matchOffers = [...(db.matchOffers || []), offer];
    assert.ok(fa.setWindDown(db, owner, true, 'Closing the site').ok);
    const count = db.matches.length, escrow = journal.balance(db, 'match:' + waiting.id + ':escrow');
    ok(/winding down/.test(make(A, { prizeType: 'cash', cashEntryDollars: '5', stakeSource: 'cash' }).error || ''), 'a $5 cash match is refused');
    ok(/winding down/.test(make(B, { entryPreset: 'free', prizeType: 'free' }).error || ''), 'a free match is refused too (owner decision)');
    eq(db.matches.length, count, 'no match was left behind');
    const join = await call(v9, db, { user: B, session: {} }, 'POST', '/matches/' + waiting.id + '/join', {});
    ok(/winding down/.test(join.msg) && waiting.status === 'waiting' && !waiting.joinerId, 'joining a waiting match is refused: ' + join.msg);
    eq(journal.balance(db, 'match:' + waiting.id + ':escrow'), escrow, 'the creator\'s stake is unchanged');
    ok(/winding down/.test(_test.voteNextMatch(db, old, A, 'rematch').error || ''), 'Rematch is refused');
    ok(/winding down/.test(_test.createMatchOffer(db, old, A, 'rematch').error || ''), 'a rematch offer is refused');
    ok(/winding down/.test(_test.acceptMatchOffer(db, offer, B).error || '') && offer.status === 'pending', 'accepting an offer is refused');
    eq(db.matches.length, count, 'still no new match');
    // Matches already running finish as usual.
    ok(cash.settleCash(db, running, [C.id]).ok && running.cashSettledAt, 'a running cash match settles (prize on hold)');
    ok(cash.refundCash(db, waiting).ok && journal.balance(db, 'match:' + waiting.id + ':escrow') === 0, 'a waiting match is refunded');
    assert.ok(fa.setWindDown(db, owner, false, 'Site reopened').ok);
    waiting.status = 'cancelled';
    const reopened = make(A, { entryPreset: 'free', prizeType: 'free' });
    ok(reopened.match, 'wind-down off: matches open again: ' + JSON.stringify(reopened.error || ''));
  });
  await step('C4 purchases and funded promises are refused; settlements of old promises go through', async () => {
    const db = prodWorld({ capital: 500000, cashOf });
    const owner = U(db, OWNER), admin = U(db, ADMIN), A = U(db, ALPHA), B = U(db, BRAVO);
    // Before: a funded gift card and a staff budget.
    const card = giftcards.createGiftCards(db, owner, { amountTokens: '5', quantity: 1, maxRedemptions: 1, reason: 'Event prize' });
    ok(card.cards?.length === 1, 'baseline: a gift card is created');
    assert.ok(fa.setStaffBudget(db, owner, admin, 50, 100).ok);
    assert.ok(fa.fundStaffBudget(db, owner, admin, 20, 'Budget for events').ok);
    ok(np.ownerBypass(db, owner), 'baseline: the owner live test may buy');
    assert.ok(fa.setWindDown(db, owner, true, 'Closing the site').ok);
    const W = fa.WIND_DOWN;
    ok(!fa.tokenSalesActive(db), 'Token sales are off');
    ok(/not available yet/.test(payments.createOrder(db, A, { packageId: 'pkg_10', kind: 'tokens', providerName: 'nowpayments', termsVersion: 't', coin: 'USDT' }).error || ''), 'a crypto Token order is refused');
    ok(!np.ownerBypass(db, owner), 'the owner live test is off too');
    const capital = payments.createOrder(db, owner, { kind: 'capital', providerName: 'nowpayments', termsVersion: 't', amountCents: 10000, coin: 'USDT' });
    ok(capital.order && capital.order.kind === 'capital', 'an owner capital deposit can still be created: ' + JSON.stringify(capital.error || ''));
    eq(fa.grant(db, owner, { kind: 'funded_tokens', recipientId: A.id, amount: 5, reason: 'Wind-down test' }).error, W, 'an owner grant is refused');
    eq(fa.grant(db, owner, { kind: 'funded_tokens', recipientId: A.id, amount: 5, reason: 'Wind-down test', reference: 'adjustment:adj_0123abcd', fromAdjustment: 'true' }).error, W, 'a grant form that types an adjustment reference is still refused');
    const adj = adjustments.create(db, owner, { requestKey: 'k-' + crypto.randomBytes(4).toString('hex'), userId: A.id, balanceType: 'backed', direction: 'credit', amount: '5', reasonCode: 'accounting_mistake', reasonText: 'A prize that was never credited', confirm: 'I confirm this balance adjustment is correct' });
    ok(adj.ok && adj.adjustment.status === 'done', 'a balance adjustment credit (correcting a claim) goes through: ' + JSON.stringify(adj.error || ''));
    eq(fa.staffGrant(db, admin, A, 1, 'Wind-down test').error, W, 'a staff grant is refused');
    eq(fa.fundStaffBudget(db, owner, admin, 10, 'More budget').error, W, 'funding a staff budget is refused');
    ok(fa.defundStaffBudget(db, owner, admin, 'Budget returned').releasedCents === 2000, 'returning a staff budget works');
    eq(giftcards.createGiftCards(db, owner, { amountTokens: '5', quantity: 1, maxRedemptions: 1, reason: 'Event prize' }).error, W, 'a new gift card is refused');
    const red = giftcards.redeemGiftCard(db, B, (card.codes && card.codes[0]) || card.cards[0].code); // codes are stored sealed when a ledger key exists
    ok(!red.error, 'a gift card funded before is redeemed: ' + JSON.stringify(red.error || ''));
    eq(giveaways.create(db, owner, { title: 'Prize draw', prizeType: 'tokens', prizeTokens: '1', winners: 1, minutes: 60 }).error, W, 'a new giveaway is refused');
    const g = { id: 'gvw_' + crypto.randomBytes(8).toString('hex'), title: 'Old draw', prizeType: 'tokens', prizeCents: 100, unpaidWinnerIds: [B.id], latePaidIds: [] };
    ok(giveaways.payUnpaid(db, g, owner).ok && g.latePaidIds.includes(B.id), 'an old unpaid giveaway prize is paid');
    const t = { id: 'trn_' + crypto.randomBytes(8).toString('hex'), title: 'Old cup', unpaidPrizes: [{ userId: B.id, amountCents: 100, label: '1st' }], prizeTransactionIds: [] };
    ok(tournaments.payUnpaidPrizes(db, t, owner).ok && t.unpaidPrizes[0].paidAt, 'an old unpaid tournament prize is paid');
    eq(economy.reserveProblem(db, { amountCents: 1000, from: 'business' }), W, 'a new tournament prize is refused before anything is released');
    eq(economy.reserve(db, { key: 'tournament:trn_x', amountCents: 1000, from: 'business', actorUserId: owner.id, reason: 'prize' }).error, W, 'and its reservation');
    eq(economy.reserve(db, { key: 'referral:ref_x', amountCents: 100, from: 'business', reason: 'Referral reward' }).error, W, 'a referral reward is refused (recorded unfunded)');
    ok(economy.reserve(db, { key: 'bonus:ord_x', amountCents: 100, from: 'business', reason: 'Purchase bonus' }).ok, 'the bonus of a payment already made is still honoured');
    ok(economy.reserve(db, { key: 'tournament:trn_y', amountCents: 100, from: 'business', reason: 'Prize kept', restore: true }).ok, 'a restore is allowed');
    for (const k of ['shop', 'tips', 'tournamentJoin', 'tokenRequests']) ok(store.featurePaused(db, k), k + ' is paused');
    ok(!store.featurePaused(db, 'tournaments'), 'check-in and play in tournaments that already exist go on (only new sign-ups close)');
    for (const k of ['giftCards', 'giftStore', 'support']) ok(!store.featurePaused(db, k), k + ' stays open');
    // Withdrawals: request and reject (money back).
    const w = cash.requestWithdrawal(db, B, 2000, { req: EDGE }).withdrawal;
    const before = cash.cashBalances(db, B.id).available;
    ok(cash.review(db, owner, w.id, 'reject', 'Wind-down test reject').ok && cash.cashBalances(db, B.id).available === before + 2000, 'a rejected withdrawal gives the money back');
    assert.ok(fa.setWindDown(db, owner, false, 'Site reopened').ok);
    ok(fa.tokenSalesActive(db) && !store.featurePaused(db, 'shop') && economy.reserve(db, { key: 'referral:ref_y', amountCents: 100, from: 'business', reason: 'Referral reward' }).ok, 'wind-down off: back to normal');
  });
  await step('C5 the site banner says what is closed and what stays open', async () => {
    const html = require('../lib/html');
    const page = html.layout({ title: 'Home', body: '<main></main>', user: { ...structuredClone(ALPHA), platformMaintenance: { windDown: true } } });
    ok(/Winding down/.test(page) && /Withdrawals, refunds, gift card redemption and the gift card store stay open/.test(page), 'the banner is shown');
    const plain = html.layout({ title: 'Home', body: '<main></main>', user: { ...structuredClone(ALPHA), platformMaintenance: null } });
    ok(!/Winding down/.test(plain), 'not without the wind-down');
  });
  await step('C6 a funded prize can be lowered (never raised) and a paid gift card enabled again', async () => {
    goOffline();
    process.env.TOKENBLOX_SANDBOX = '1';
    try {
      const db = store.defaultDb();
      db.users = [OWNER, ...PLAYERS].map((u) => structuredClone(u));
      store.normalizeDb(db);
      db.settings.finance = { ...(db.settings.finance || {}), packages: [{ id: 'pkg_10', priceCents: 1299, tokens: 1000, bonusTokens: 0, active: true }] };
      economy.ensureLegacyBaseline(db);
      post(db, [{ account: 'provider:testpay:settled', currency: 'USD', amount: 100000 }, { account: 'equity:owner_capital', currency: 'USD', amount: -100000 }]);
      const owner = U(db, OWNER), B = U(db, BRAVO), W = fa.WIND_DOWN;
      // Before the wind-down: a 20 Token prize, and Bravo's paid 10 Token gift card raised to 15 by the owner, then disabled.
      const t = { id: 'trn_' + crypto.randomBytes(8).toString('hex'), title: 'Wind-down cup', format: 'single_elimination', mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, maxEntrants: 4, maxPlayers: 4, prizeCents: 2000, seeding: 'registration', checkInRequired: false, spectatorVisible: true, status: 'open', playerIds: [], teamIds: [], entrants: [], bracketStages: [], matchIds: [], prizeTransactionIds: [], createdAt: iso(DAY), lateJoinMinutes: 0 };
      tournaments.ensureTournament(t); db.tournaments.push(t);
      assert.ok(tournaments.fundPrize(db, t, owner).ok);
      const prizeLeft = () => economy.reservedLeft(db, 'tournament:' + t.id);
      eq(prizeLeft(), 2000, 'baseline: 20 Tokens set aside');
      const gc = payments.createOrder(db, B, { packageId: 'pkg_10', kind: 'giftcard', providerName: 'testpay', termsVersion: 't' }).order;
      const raw = JSON.stringify({ id: 'evt_gc_' + crypto.randomBytes(3).toString('hex'), currency: 'USD', type: 'captured', orderId: gc.id, txnId: 'tx_' + gc.id, amountCents: payments.totalOf(gc) });
      const ts = Math.floor(Date.now() / 1000), sig = crypto.createHmac('sha256', process.env.TESTPAY_WEBHOOK_SECRET).update(ts + '.' + raw).digest('hex');
      payments.receiveWebhook(db, 'testpay', raw, { 'x-testpay-signature': 't=' + ts + ',v1=' + sig });
      const card = db.giftCards.find((c) => c.orderId === gc.id);
      assert.ok(card && card.paid, 'a paid gift card');
      assert.ok(giftcards.addExtraValue(db, owner, card, 15, { acknowledged: true, reason: 'Apology for an outage', mfaFresh: true }).ok);
      assert.ok(giftcards.setGiftCardDisabled(db, owner, card.id, true, 'Checking the purchase').card && card.disabledAt);
      assert.ok(fa.setWindDown(db, owner, true, 'Closing the site').ok);
      // Lowering the prize: what the old reservation gives back covers it.
      t.prizeCents = 1000;
      const lower = tournaments.fundPrize(db, t, owner);
      ok(lower.ok, 'lowering 20 -> 10 Tokens is allowed: ' + JSON.stringify(lower.error || ''));
      eq([prizeLeft(), t.prizeFundedCents], [1000, 1000], '10 Tokens stay set aside');
      t.prizeCents = 3000;
      const raise = tournaments.fundPrize(db, t, owner);
      ok(String(raise.error || '').includes(W), 'raising it is refused: ' + raise.error);
      eq([prizeLeft(), t.prizeFundedCents], [1000, 1000], 'the 10 Token prize is unchanged');
      t.prizeCents = 1000;
      // The buyer already paid for the card: enabling it again sets its extra value aside again.
      const en = giftcards.setGiftCardDisabled(db, owner, card.id, false, 'Purchase checked, all fine');
      ok(en.card && !card.disabledAt, 'a paid gift card is enabled again: ' + JSON.stringify(en.error || ''));
      eq(economy.reservedLeft(db, 'giftcard:' + card.id), finance.backingOf(db, card.extraCents), 'its extra value is set aside again');
    } finally { delete process.env.TOKENBLOX_SANDBOX; }
  });

  console.log('D. FIN-2 the Token sales switch while real money is on');
  await step('D1 "Stop Token sales" works while real money is on; old data unchanged', async () => {
    const db = prodWorld({ cashOf });
    ok(fa.realMoneyActive(db) && db.settings.finance.tokenSalesEnabled !== true && fa.tokenSalesActive(db), 'real money on, no switch pressed since: Token sales stay on (nothing changes on deploy)');
    const auth = withCode(db, OWNER);
    const stop = await call(financeRoutes, db, auth, 'POST', '/admin/finance/token-sales', { tokenSalesEnabled: '0' });
    ok(/switched off/.test(stop.msg) && !fa.tokenSalesActive(db), 'pressing Stop stops Token sales: ' + stop.msg);
    ok(cash.open(db).ok, 'cash play and withdrawals are not affected');
    const start = await call(financeRoutes, db, auth, 'POST', '/admin/finance/token-sales', { tokenSalesEnabled: '1' });
    ok(/switched on/.test(start.msg) && fa.tokenSalesActive(db), 'pressing Start starts them again: ' + start.msg);
  });

  console.log('E. FIN-3 claims, reconciliation and pooled-account checks');
  await step('E1 per-player claims add up to the obligations; CSV; checks catch tampering only', async () => {
    goOffline();
    process.env.TOKENBLOX_SANDBOX = '1';
    try {
      const db = store.defaultDb();
      db.users = [OWNER, ...PLAYERS].map((u) => structuredClone(u));
      store.normalizeDb(db);
      db.settings.finance = { ...(db.settings.finance || {}), packages: [{ id: 'pkg_10', priceCents: 1299, tokens: 1000, bonusTokens: 0, active: true }] };
      economy.ensureLegacyBaseline(db);
      post(db, [{ account: 'provider:testpay:settled', currency: 'USD', amount: 100000 }, { account: 'equity:owner_capital', currency: 'USD', amount: -100000 }]);
      const owner = U(db, OWNER), A = U(db, ALPHA), B = U(db, BRAVO), C = U(db, CHARLIE), D = U(db, DELTA);
      let seq = 0;
      const webhook = (body) => {
        const raw = JSON.stringify({ id: 'evt_' + (++seq) + '_' + crypto.randomBytes(3).toString('hex'), currency: 'USD', ...body });
        const ts = Math.floor(Date.now() / 1000), sig = crypto.createHmac('sha256', process.env.TESTPAY_WEBHOOK_SECRET).update(ts + '.' + raw).digest('hex');
        return payments.receiveWebhook(db, 'testpay', raw, { 'x-testpay-signature': 't=' + ts + ',v1=' + sig });
      };
      // Alpha and Bravo buy $10 of Tokens and each stake $5 in one cash match.
      const orders = {};
      for (const u of [A, B]) {
        const o = payments.createOrder(db, u, { packageId: 'pkg_10', kind: 'tokens', providerName: 'testpay', termsVersion: 't' }).order;
        webhook({ type: 'captured', orderId: o.id, txnId: 'tx_' + o.id, amountCents: payments.totalOf(o) });
        orders[u.id] = o;
      }
      const m = _test.createMatch(db, A, { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, prizeType: 'cash', cashEntryDollars: '5', stakeSource: 'tokens' }, { testCash: true }).match;
      m.joinerId = B.id; m.joinerPlayerIds = [B.id]; m.status = 'active';
      assert.ok(cash.lockStake(db, m, B, m.entryCents, { testOverride: true, source: 'tokens' }).ok);
      // Charlie: $40 Real Money, $30 payout in flight.
      post(db, [{ account: 'provider:testpay:settled', currency: 'USD', amount: 4000 }, { account: 'player:' + C.id + ':cash:available', currency: 'USD', amount: -4000 }]);
      const w = cash.requestWithdrawal(db, C, 3000, { testOverride: true }).withdrawal;
      if (w.status !== 'approved') cash.review(db, owner, w.id, 'approve', 'test approve');
      cash.markProcessing(db, w);
      // Delta: a $15 Real Money grant (on hold) and a $150 backed grant that waits 24 hours.
      assert.ok(fa.grant(db, owner, { kind: 'cash', recipientId: D.id, amount: 15, reason: 'test cash grant' }).ok);
      assert.ok(fa.grant(db, owner, { kind: 'funded_tokens', recipientId: D.id, amount: 150, reason: 'test big grant' }).grant.status === 'waiting');
      // Bravo buys a paid gift card (not redeemed).
      const gc = payments.createOrder(db, B, { packageId: 'pkg_10', kind: 'giftcard', providerName: 'testpay', termsVersion: 't' });
      webhook({ type: 'captured', orderId: gc.order.id, txnId: 'tx_' + gc.order.id, amountCents: payments.totalOf(gc.order) });
      // A held $3 sale for Alpha, a 30-day $2 service for Bravo.
      assert.ok(economy.sell(db, A, { sku: 'giftcard:test', name: 'Test card', priceCents: 300, category: 'giftcards', deliver: () => {}, hold: true, order: ['funded'] }).ok);
      assert.ok(economy.sell(db, B, { sku: 'vip', name: 'VIP', priceCents: 200, category: 'vip', deferDays: 30, deliver: () => {} }).ok);
      // Earmarks: a $20 tournament prize and a $25 staff budget.
      assert.ok(economy.reserve(db, { key: 'tournament:trn_test', amountCents: 2000, from: 'business', reason: 'test prize' }).ok);
      assert.ok(economy.reserve(db, { key: 'staff:usr_staff', amountCents: 2500, from: 'business', reason: 'test budget' }).ok);
      // Alpha's purchase is refunded after half of it was staked: owed to TokenBlox.
      webhook({ type: 'refunded', orderId: orders[A.id].id, txnId: 'tx_' + orders[A.id].id, amountCents: payments.totalOf(orders[A.id]) });

      ok(typeof economy.playerClaims === 'function', 'playerClaims exists');
      const c = economy.playerClaims(db), row = (u) => c.rows.find((r) => r.userId === u.id) || {};
      eq([row(B).total, row(B).backedTokens, row(B).escrow, row(B).giftCards, row(B).paidNotDelivered], [2000, 300, 500, 1000, 200], 'Bravo $20: backed $3, escrow $5, gift card $10, service $2');
      eq([row(A).total, row(A).escrow, row(A).paidNotDelivered, row(A).owedToTokenblox], [800, 500, 300, 800], 'Alpha $8: escrow $5, held sale $3; owes TokenBlox $8');
      eq([row(C).total, row(C).cashAvailable, row(C).payoutInFlight], [4000, 1000, 3000], 'Charlie $40: available $10, in flight $30');
      eq([row(D).total, row(D).cashHold, row(D).grantsWaiting], [16500, 1500, 15000], 'Delta $165: hold $15, waiting grant $150');
      eq([c.playersTotal, c.earmarks['reserved:tournament'], c.earmarks['reserved:staff'], c.obligationsTotal, c.difference, c.unattributedTotal], [23300, 2000, 2500, 27800, 0, 0], 'players $233 + earmarks $45 = obligations $278, difference $0');
      const csv = analytics.exportRows(db, 'claims', analytics.range({ range: 'all' }));
      ok(csv, 'claims CSV exists');
      const head = csv[0], tot = head.indexOf('total_claim_usd');
      const players = csv.slice(1).filter((r) => r[1] && /^usr_/.test(r[1]));
      eq(players.reduce((s, r) => s + Math.round(Number(r[tot]) * 100), 0), 23300, 'the CSV player rows sum to $233.00');
      eq(csv.find((r) => r[0] === 'DIFFERENCE')[tot], '0.00', 'DIFFERENCE 0.00');
      ok(csv.find((r) => r[0] === 'OBLIGATIONS_TOTAL')[tot] === '278.00' && csv.some((r) => r[0] === 'EARMARK' && r[1] === 'reserved:staff'), 'obligations and earmarks are listed');
      eq(analytics.exportRows(db, 'players', analytics.range({ range: 'all' }))[0].length, 12, 'the players CSV is unchanged');
      // The finance page shows the reconciliation.
      const page = require('../lib/financehtml').financePage(db, owner, {}, '');
      ok(/Reconciliation/.test(page) && /Checked against real balances/.test(page) && /type=claims/.test(page), 'the finance page shows the reconciliation');
      // Clean books: no issue; tampering is caught (high, never freezing).
      ok(typeof economy.claimIssues === 'function', 'claimIssues exists');
      eq(economy.claimIssues(db), [], 'clean books: no claim issue');
      eq(security.integrityCheck(db).filter((i) => /mismatch/.test(i.key)).map((i) => i.key), [], 'integrity check clean');
      const t1 = structuredClone(db); t1.matches.find((x) => x.id === m.id).cashStakes[B.id].totalCents = 400;
      const t2 = structuredClone(db); t2.finance.withdrawals.find((x) => x.id === w.id).status = 'completed';
      const t3 = structuredClone(db); t3.finance.cashHolds[0].releasedAt = new Date().toISOString();
      const keys = (d) => economy.claimIssues(d).map((i) => i.key + '/' + i.severity);
      eq(keys(t1), ['escrow_mismatch:' + m.id + '/high'], 'a stake edited by −$1 is caught');
      eq(economy.playerClaims(t1).unattributed['match:' + m.id + ':escrow'], 100, '$1.00 unattributed');
      eq(keys(t2), ['payout_in_flight_mismatch/high'], 'a payout marked completed without the books is caught');
      eq(economy.playerClaims(t2).unattributedTotal, 3000, '$30.00 unattributed');
      eq(keys(t3), ['cash_hold_mismatch:' + D.id + '/high'], 'a hold released without the books is caught');
      t1.securityState = { lastIssues: security.integrityCheck(t1) };
      ok(t1.securityState.lastIssues.some((i) => i.key === 'escrow_mismatch:' + m.id) && cash.open(t1).ok, 'the integrity check reports it and real money stays open (alert only)');
    } finally { delete process.env.TOKENBLOX_SANDBOX; }
  });
  await step('E2 no false alarm through normal cash lifecycles', async () => {
    goOffline();
    process.env.TOKENBLOX_SANDBOX = '1';
    try {
      const db = store.defaultDb();
      db.users = [OWNER, ...PLAYERS].map((u) => structuredClone(u));
      store.normalizeDb(db);
      economy.ensureLegacyBaseline(db);
      post(db, [{ account: 'provider:testpay:settled', currency: 'USD', amount: 100000 }, { account: 'equity:owner_capital', currency: 'USD', amount: -100000 }]);
      const owner = U(db, OWNER), A = U(db, ALPHA), B = U(db, BRAVO);
      for (const u of [A, B]) post(db, [{ account: 'provider:testpay:settled', currency: 'USD', amount: 5000 }, { account: 'player:' + u.id + ':cash:available', currency: 'USD', amount: -5000 }]);
      const clean = (label) => eq(economy.claimIssues(db), [], label);
      const pair = () => { const m = _test.createMatch(db, A, { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, prizeType: 'cash', cashEntryDollars: '10', stakeSource: 'cash' }, { testCash: true }).match; m.joinerId = B.id; m.joinerPlayerIds = [B.id]; m.status = 'active'; assert.ok(cash.lockStake(db, m, B, m.entryCents, { testOverride: true, source: 'cash' }).ok); return m; };
      const m = pair(); clean('two $10 stakes locked');
      cash.settleCash(db, m, [A.id]); clean('settled (prize on hold, fee)');
      assert.ok(cash.reverseSettlement(db, m, 'apl_1', owner.id).ok); clean('an appeal reversed the settlement');
      cash.refundCash(db, m); m.status = 'cancelled'; clean('refunded after the reversal');
      const m2 = pair(); cash.settleCash(db, m2, [B.id]); cash.releaseHolds(db, Date.now() + 8 * DAY); clean('second match settled, holds released');
      const w = cash.requestWithdrawal(db, B, 2000, { testOverride: true }).withdrawal;
      if (w.status !== 'approved') cash.review(db, owner, w.id, 'approve', 'test approve');
      cash.markProcessing(db, w); clean('withdrawal processing');
      cash.applyPayoutResult(db, w, 'paid', 'test'); clean('payout paid');
      const w2 = cash.requestWithdrawal(db, A, 2000, { testOverride: true, nowMs: Date.now() + 2 * DAY }).withdrawal;
      if (w2.status !== 'approved') cash.review(db, owner, w2.id, 'approve', 'test approve');
      cash.markProcessing(db, w2); cash.applyPayoutResult(db, w2, 'failed', 'test'); clean('a failed payout (money back)');
      assert.ok(fa.grant(db, owner, { kind: 'cash', recipientId: A.id, amount: 5, reason: 'test cash grant' }).ok); clean('a Real Money grant on hold');
      cash.releaseHolds(db, Date.now() + 30 * DAY); clean('and released');
      eq(economy.playerClaims(db).difference, 0, 'the reconciliation still balances');
    } finally { delete process.env.TOKENBLOX_SANDBOX; }
  });
  await step('E3 a match receivable for legacy Tokens is not a dollar debt in the claims statement', async () => {
    goOffline();
    process.env.TOKENBLOX_SANDBOX = '1';
    try {
      // Every player has 100 legacy Tokens; legacy-Token matches are on.
      const db = store.defaultDb();
      db.users = [OWNER, ADMIN, ...PLAYERS].map((u) => structuredClone(u));
      for (const u of db.users) store.appendLedger(db, { legacySeed: true, userId: u.id, amountCents: 10000, type: 'test_credit', note: 'test seed' });
      store.normalizeDb(db);
      db.settings.finance = { ...(db.settings.finance || {}), legacyTokensUsable: true };
      economy.ensureLegacyBaseline(db);
      post(db, [{ account: 'provider:testpay:settled', currency: 'USD', amount: 100000 }, { account: 'equity:owner_capital', currency: 'USD', amount: -100000 }]);
      const owner = U(db, OWNER), A = U(db, ALPHA), B = U(db, BRAVO);
      const legacyBal = (u) => (db.ledger || []).filter((e) => e.userId === u.id).reduce((s, e) => s + Number(e.amountCents || 0), 0);
      // A 5 Token legacy match: staff award Alpha, Alpha spends the prize, the owner changes the result.
      const m = _test.createMatch(db, A, { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, entryCents: 500, prizeType: 'legacy' }).match;
      assert.ok(m, 'legacy match created');
      m.joinerId = B.id; m.joinerPlayerIds = [B.id];
      for (const u of [A, B]) if (!_test.hasEntryLock(db, m.id, u.id)) finance.debit(db, { userId: u.id, amountCents: 500, type: 'match_lock', matchId: m.id, note: 'Entry locked' });
      m.status = 'active'; m.startedAt = iso(10 * MIN); m.readyUserIds = [A.id, B.id];
      disputes.openCase(db, m, 'staff_call');
      assert.ok(disputes.resolve(db, U(db, ADMIN), m, 'award_creator', 'Staff checked the proof in the chat').ok);
      finance.debit(db, { userId: A.id, amountCents: legacyBal(A), type: 'shop_purchase', order: ['promo'], note: 'spent' });
      assert.ok(_test.changeMatchDecision(db, owner, m, 'award_joiner', 'Owner looked at the VOD').ok);
      const rc = (db.finance.receivables || []).filter((r) => r.matchId === m.id && r.userId === A.id && !r.settledAt);
      ok(rc.length === 1 && rc[0].amountCents > 0, 'Alpha owes the spent legacy prize back (a match receivable)');
      const row = (c, u) => c.rows.find((r) => r.userId === u.id) || { owedToTokenblox: 0 };
      eq(row(economy.playerClaims(db), A).owedToTokenblox, 0, 'not counted as owed to TokenBlox in dollars (before: $' + (rc[0].amountCents / 100).toFixed(2) + ')');
      // A receivable that is not from a match (a balance adjustment) is still a dollar debt.
      fa.ensure(db).receivables.push({ id: 'rcv_test_adjustment', userId: B.id, amountCents: 300, adjustmentId: 'adj_test', reason: 'test', createdAt: new Date().toISOString(), settledAt: null });
      eq(row(economy.playerClaims(db), B).owedToTokenblox, finance.backingOf(db, 300), 'an adjustment receivable is still counted');
    } finally { delete process.env.TOKENBLOX_SANDBOX; }
  });

  await step('F1 no "Pay with" choice: every entry is Real Money first, then purchased Tokens (owner decision, October 2026)', async () => {
    goOffline();
    process.env.TOKENBLOX_SANDBOX = '1';
    try {
      const db = store.defaultDb();
      db.users = [OWNER, ...PLAYERS].map((u) => structuredClone(u));
      store.normalizeDb(db);
      db.settings.finance = { ...(db.settings.finance || {}), packages: [{ id: 'pkg_10', priceCents: 1299, tokens: 1000, bonusTokens: 0, active: true }] };
      economy.ensureLegacyBaseline(db);
      post(db, [{ account: 'provider:testpay:settled', currency: 'USD', amount: 100000 }, { account: 'equity:owner_capital', currency: 'USD', amount: -100000 }]);
      const A = U(db, ALPHA), C = U(db, CHARLIE);
      let seq = 0;
      const buy = (u) => {
        const o = payments.createOrder(db, u, { packageId: 'pkg_10', kind: 'tokens', providerName: 'testpay', termsVersion: 't' }).order;
        const raw = JSON.stringify({ id: 'evt_f1_' + (++seq), currency: 'USD', type: 'captured', orderId: o.id, txnId: 'tx_' + o.id, amountCents: payments.totalOf(o) });
        const ts = Math.floor(Date.now() / 1000), sig = crypto.createHmac('sha256', process.env.TESTPAY_WEBHOOK_SECRET).update(ts + '.' + raw).digest('hex');
        payments.receiveWebhook(db, 'testpay', raw, { 'x-testpay-signature': 't=' + ts + ',v1=' + sig });
      };
      buy(A); buy(C);
      post(db, [{ account: 'provider:testpay:settled', currency: 'USD', amount: 500 }, { account: 'player:' + A.id + ':cash:available', currency: 'USD', amount: -500 }]);
      const make = (u, source) => _test.createMatch(db, u, { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, prizeType: 'cash', cashEntryDollars: '5', stakeSource: source }, { testCash: true });
      // Alpha has $5 Real Money and $10 of Tokens and still posts "tokens": the Real Money is used.
      const a = make(A, 'tokens');
      ok(a.match, 'Alpha creates a $5 match (' + (a.error || 'ok') + ')');
      const sa = a.match.cashStakes[A.id];
      ok(sa.cashCents === 500 && sa.tokenCents === 0, 'a posted "tokens" is ignored: Real Money first ($' + (sa.cashCents / 100) + ' Real Money, $' + (sa.tokenCents / 100) + ' Tokens)');
      // Charlie only has Tokens and posts "cash": before, that was refused; now the Tokens pay.
      const c = make(C, 'cash');
      ok(c.match && c.match.cashStakes[C.id].tokenCents === 500, 'a posted "cash" is ignored: purchased Tokens pay when there is no Real Money (' + (c.error || 'ok') + ')');
      // The pages no longer offer the choice.
      const html = require('../lib/v9html');
      const page = html.createMatchPage(db, U(db, BRAVO));
      ok(/name="entryPreset" value="500"/.test(page) && !/stakeSource|>Pay with</.test(page), 'Create Match has paid entries and no Pay with choice');
      const room = html.matchPage(db, U(db, BRAVO), a.match, '');
      ok(/id="matchJoinForm"/.test(room) && /form="matchJoinForm"/.test(room) && !/stakeSource|>Pay with</.test(room), 'the join form has no Pay with choice; its button sits in the action bar');
    } finally { delete process.env.TOKENBLOX_SANDBOX; }
  });

  if (failed.length) { console.error('\n' + failed.length + ' part(s) failed: ' + failed.join(' | ')); process.exit(1); }
  console.log('\nTokenBlox finance fix checks passed (' + checks + ' checks)');
})().catch((e) => { console.error(e); process.exit(1); });
