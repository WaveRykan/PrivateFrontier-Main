'use strict';
// Manual BTC payouts (lib/btc.js, lib/btcCheck.js, lib/btcPayout.js). No network and no real
// Bitcoin: a stand-in plays two Esplora APIs (BTC_API_URL, BTC_API_URL_2) over one small chain
// model (blocks, a mempool per API, conflicts, replace-by-fee), and the price sources.
// data/db.json is never touched.
//
//   Part A (in memory): switches and setup problems; mainnet address checks; the price (sources
//   agree, disagree, fail, go stale); the signed quote and the rate lock; a normal payout (mempool →
//   confirmations → paid, the network fee booked); a payout started after the lock ran out (priced
//   again, player told); every rejection (amount, foreign coins, extra recipient, old transaction,
//   reused id); replace-by-fee and double spends; a transaction never found or slow (never refunded,
//   one alert); APIs that disagree or fail; "not sent" (held until every wallet coin is spent deep,
//   blocked by a transfer, empty wallet, two checks, never refunded automatically: only the owner
//   returns the money, with every safeguard); the watch after a refund; one BTC payout at a
//   time; manual USDT untouched; duplicate claims and job runs. The books are checked throughout.
//   Part B (HTTP, the real server.js in a throw-away folder, sandbox money mode): the player picks
//   Bitcoin, saves an address, sees the BTC amount, withdraws with the signed price; a stale or
//   changed price is refused; the owner (two-step code) starts and records the payout; the payout
//   job confirms it on both API stand-ins.
//
//   node scripts/btc-payout-smoke.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');

process.env.LEDGER_SECRET = process.env.LEDGER_SECRET || 'btc-payout-ledger-key-0123456789abcdef';
process.env.PF_QUIET_SECURITY_LOG = '1';
process.env.TOKENBLOX_SANDBOX = '1';
process.env.TESTPAY_WEBHOOK_SECRET = 'btc-smoke-testpay-secret-0123456789';
process.env.PF_TEST_NOT_SENT_WAIT_MS = String(30 * 60000);
for (const k of ['NODE_ENV', 'PAYOUTS_MANUAL_USDT', 'ETH_RPC_URL', 'ETH_RPC_URL_2', 'PAYOUT_FROM_ADDRESS', 'PAYOUTS_MANUAL_BTC', 'BTC_API_URL', 'BTC_API_URL_2', 'PAYOUT_BTC_FROM_ADDRESSES', 'BTC_MIN_CONFIRMATIONS', 'BTC_PRICE_SOURCES', 'BTC_PRICE_MAX_SPREAD_PCT', 'BTC_RATE_LOCK_HOURS', 'BTC_PRICE_TEST_BASE']) delete process.env[k];

const APP = path.join(__dirname, '..');
const store = require('../lib/store');
const journal = require('../lib/journal');
const economy = require('../lib/economy');
const finance = require('../lib/finance');
const payments = require('../lib/payments');
const cash = require('../lib/cash');
const terms = require('../lib/terms');
const btc = require('../lib/btc');
const btcCheck = require('../lib/btcCheck');
const btcPayout = require('../lib/btcPayout');

let checks = 0;
const ok = (c, m) => { assert.ok(c, m); checks++; };
const eq = (a, b, m) => { assert.deepEqual(a, b, m); checks++; };
const DAY = 86400000, MIN = 60000;
const WALLET = 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu';          // the payout wallet (Phantom)
const PLAYER_ADDR = 'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr';
const OTHER = '3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy';
const FOREIGN = '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa';
const person = (n, username, extra = {}) => ({ id: 'usr_00000000000000' + String(n).padStart(2, '0'), username, displayName: username, discordId: '95000000000000' + String(n).padStart(4, '0'), accountStanding: 'good', connections: { roblox: { connected: true, userId: String(79000 + n), username: username + 'RBX' } }, onboarding: { completedAt: new Date(Date.now() - 30 * DAY).toISOString() }, notificationPreferences: {}, createdAt: new Date(Date.now() - 40 * DAY).toISOString(), residency: { code: 'IL', setAt: new Date().toISOString() }, ...extra });
const OWNER = person(1, 'Boss', { isAdmin: true, staffRole: 'owner' });
const ALPHA = person(11, 'Alpha'), BRAVO = person(12, 'Bravo');

// ---------------- the chain and the two APIs ----------------
// One chain model; each API sees every confirmed transaction and its own mempool (seen sets),
// can lag (tip), fail (down) or be told to forget a transaction.
function chain() {
  const c = { height: 900000, txs: new Map(), apis: [{ seen: new Set(), down: false, lag: 0, hide: new Set() }, { seen: new Set(), down: false, lag: 0, hide: new Set() }], n: 0 };
  const block = (h) => '00000000000000000002' + crypto.createHash('sha256').update('b' + h).digest('hex').slice(0, 44);
  c.tx = ({ inputs, outputs, fee = 500, rbf = false, from = WALLET }) => {
    const txid = crypto.createHash('sha256').update('tx' + (++c.n) + JSON.stringify(outputs)).digest('hex');
    const vin = inputs.map((op) => { const [t, v] = op.split(':'); const prev = c.txs.get(t).vout[Number(v)]; return { txid: t, vout: Number(v), prevout: { scriptpubkey_address: prev.scriptpubkey_address, value: prev.value }, sequence: rbf ? 0xfffffffd : 0xffffffff }; });
    const t = { txid, vin, vout: outputs.map(([a, v]) => ({ scriptpubkey_address: a, scriptpubkey_type: a ? 'v0_p2wpkh' : 'op_return', value: v })), fee, status: { confirmed: false }, from };
    c.txs.set(txid, t);
    for (const api of c.apis) api.seen.add(txid);
    return t;
  };
  // Coins arriving at an address from outside (already confirmed).
  c.fund = (address, value) => { const prevId = crypto.createHash('sha256').update('cb' + (++c.n)).digest('hex'); c.txs.set(prevId, { txid: prevId, vin: [], vout: [{ scriptpubkey_address: FOREIGN, value: value + 1000 }], fee: 0, status: { confirmed: true, block_height: c.height - 100, block_hash: block(c.height - 100), block_time: Math.floor(Date.now() / 1000) - 30 * 86400 } }); const t = c.tx({ inputs: [prevId + ':0'], outputs: [[address, value]], fee: 1000, from: FOREIGN }); c.mine(t.txid, -50); return t; };
  c.mine = (txid, ago = 0, timeMs = Date.now()) => {
    const t = c.txs.get(txid);
    // A mined transaction evicts every mempool transaction spending the same coins.
    for (const o of c.txs.values()) if (o !== t && !o.status.confirmed && o.vin.some((v) => t.vin.some((w) => w.txid === v.txid && w.vout === v.vout))) { o.evicted = true; for (const api of c.apis) api.seen.delete(o.txid); }
    const h = c.height + ago;
    t.status = { confirmed: true, block_height: h, block_hash: block(h), block_time: Math.floor(timeMs / 1000) };
    for (const api of c.apis) api.seen.add(txid);
  };
  c.advance = (n) => { c.height += n; };
  const visible = (api, t) => t && !api.hide.has(t.txid) && (t.status.confirmed || api.seen.has(t.txid));
  const pub = (t) => { const { from, evicted, ...rest } = t; return JSON.parse(JSON.stringify(rest)); };
  c.answer = (i, p) => {
    const api = c.apis[i];
    if (api.down) return [503, 'down'];
    let m;
    if (p === '/blocks/tip/height') return [200, String(c.height - api.lag)];
    if ((m = p.match(/^\/tx\/([0-9a-f]{64})$/))) { const t = c.txs.get(m[1]); return visible(api, t) ? [200, pub(t)] : [404, 'Transaction not found']; }
    if ((m = p.match(/^\/tx\/([0-9a-f]{64})\/outspend\/(\d+)$/))) {
      const spenders = [...c.txs.values()].filter((t) => visible(api, t) && t.vin.some((v) => v.txid === m[1] && v.vout === Number(m[2])));
      const s = spenders.find((t) => t.status.confirmed) || spenders[0];
      return [200, s ? { spent: true, txid: s.txid, vin: s.vin.findIndex((v) => v.txid === m[1] && v.vout === Number(m[2])), status: s.status } : { spent: false }];
    }
    if ((m = p.match(/^\/address\/([A-Za-z0-9]+)\/utxo$/))) {
      const out = [];
      for (const t of c.txs.values()) if (visible(api, t)) t.vout.forEach((o, vout) => { if (o.scriptpubkey_address === m[1] && ![...c.txs.values()].some((s) => visible(api, s) && s.vin.some((v) => v.txid === t.txid && v.vout === vout))) out.push({ txid: t.txid, vout, value: o.value, status: t.status }); });
      return [200, out];
    }
    if ((m = p.match(/^\/address\/([A-Za-z0-9]+)\/txs$/))) {
      const mine = [...c.txs.values()].filter((t) => visible(api, t) && (t.vout.some((o) => o.scriptpubkey_address === m[1]) || t.vin.some((v) => v.prevout.scriptpubkey_address === m[1])));
      const mem = mine.filter((t) => !t.status.confirmed), conf = mine.filter((t) => t.status.confirmed).sort((a, b) => b.status.block_height - a.status.block_height);
      return [200, [...mem, ...conf].map(pub)];
    }
    if (/^\/address\/[A-Za-z0-9]+\/txs\/chain\//.test(p)) return [200, []];
    return [404, 'not found'];
  };
  return c;
}
// Prices: coinbase and kraken, each settable or down.
function prices() { return { coinbase: 6700000, kraken: 6710000, down: new Set() }; }
const PRICE_BASE = 'http://127.0.0.1:9/prices', API1 = 'http://127.0.0.1:9/api1', API2 = 'http://127.0.0.1:9/api2';
function fetchFor(c, px) {
  return async (url) => {
    const reply = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => (typeof body === 'string' ? JSON.parse(body) : body), text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });
    if (url.startsWith(PRICE_BASE)) {
      const name = url.slice(PRICE_BASE.length + 1);
      if (px.down.has(name)) return reply(500, { error: 'down' });
      const v = (px[name] / 100).toFixed(2);
      return name === 'coinbase' ? reply(200, { data: { amount: v, base: 'BTC', currency: 'USD' } }) : reply(200, { error: [], result: { XXBTZUSD: { c: [v, '0.01'] } } });
    }
    const i = url.startsWith(API1) ? 0 : url.startsWith(API2) ? 1 : -1;
    if (i < 0) throw new Error('unexpected URL ' + url);
    const [status, body] = c.answer(i, url.slice((i ? API2 : API1).length));
    return reply(status, body);
  };
}
function btcEnv(on = true) {
  Object.assign(process.env, { BTC_API_URL: API1, BTC_API_URL_2: API2, PAYOUT_BTC_FROM_ADDRESSES: WALLET, BTC_PRICE_TEST_BASE: PRICE_BASE });
  if (on) process.env.PAYOUTS_MANUAL_BTC = '1'; else delete process.env.PAYOUTS_MANUAL_BTC;
}

// ---------------- a world with Real Money to withdraw ----------------
function world() {
  const db = store.defaultDb();
  db.users = [structuredClone(OWNER), structuredClone(ALPHA), structuredClone(BRAVO)];
  store.normalizeDb(db);
  economy.ensureLegacyBaseline(db);
  // Settled business money and two players' released winnings (posted directly: these checks are
  // about payouts, the cash-match path has its own tests).
  journal.post(db, { kind: 'test_setup', idemKey: 'test:setup', refs: {}, lines: [{ account: 'provider:testpay:settled', currency: 'USD', amount: 100000 }, { account: 'player:' + ALPHA.id + ':cash:available', currency: 'USD', amount: -10000 }, { account: 'player:' + BRAVO.id + ':cash:available', currency: 'USD', amount: -10000 }, { account: 'equity:owner_capital', currency: 'USD', amount: -80000 }] });
  for (const p of [ALPHA, BRAVO]) terms.accept(db, U(db, p), 'withdrawals', null);
  return db;
}
const U = (db, u) => db.users.find((x) => x.id === u.id);
const books = (db, where) => { eq(journal.verify(db).map((i) => i.key), [], where + ': journal balanced'); };
// "Not sent" is never refunded by the job: after its checks the payout waits for the owner, who can
// return the money at the earliest REVIEW_MIN_MS after "not sent", right after a fresh check.
const OWNER_REASON = 'Checked the payout wallet history in Phantom: nothing was sent';
async function ownerRefund(db, job, w, extra = {}) {
  const at = Date.parse(w.manualPayout.notSent.at) + btcPayout.REVIEW_MIN_MS + MIN;
  await job(at);
  const r = btcPayout.refundNotSent(db, U(db, OWNER), w.id, { sentence: btcPayout.refundSentence(w), reason: OWNER_REASON, evidence: w.manualPayout.notSent.provenKey, ...extra }, at);
  return { r, at };
}
const priceNow = (c) => ({ usdPerBtcCents: c, sources: [{ name: 'coinbase', cents: c }, { name: 'kraken', cents: c }], at: Date.now() });
function btcWithdrawal(db, who, cents = 2000, { key = null, priceCents = 6700000 } = {}) {
  btcCheck.setPriceForTests(priceNow(priceCents));
  if (!(U(db, who).payoutDestinations || []).some((d) => d.provider === 'manual_btc' && !d.removedAt)) {
    const d = cash.setPayoutDestination(db, U(db, who), { provider: 'manual_btc', label: 'Bitcoin (BTC)', account: PLAYER_ADDR });
    assert.ok(d.ok, JSON.stringify(d));
    if (d.destination) d.destination.replacedId = null;
  }
  const q = btcPayout.issueQuote(U(db, who));
  const r = cash.requestWithdrawal(db, U(db, who), cents, { requestKey: key || 'k_' + crypto.randomBytes(4).toString('hex'), btcQuote: btcPayout.readQuote(U(db, who), q.token) });
  assert.ok(r.ok, JSON.stringify(r));
  return r.withdrawal;
}

(async () => {
  // ---------------- A1. switches ----------------
  {
    ok(!btcCheck.configured() && !btcCheck.enabled() && !cash.PAYOUTS.manual_btc.enabled(), 'nothing is on without settings');
    btcEnv(false);
    ok(btcCheck.configured() && !btcCheck.enabled(), 'configured, but off without PAYOUTS_MANUAL_BTC');
    btcEnv(true);
    ok(btcCheck.enabled() && cash.payoutMethods().some(([k]) => k === 'manual_btc'), 'PAYOUTS_MANUAL_BTC=1 + both APIs + the wallet: Bitcoin is a payout method');
    process.env.BTC_API_URL_2 = API1;
    ok(!btcCheck.enabled() && /same API/.test(btcCheck.setupProblem()), 'the second API must be another provider');
    delete process.env.BTC_API_URL_2;
    ok(!btcCheck.enabled() && /BTC_API_URL_2/.test(btcCheck.setupProblem()), 'two APIs are required');
    process.env.BTC_API_URL_2 = API2;
    process.env.PAYOUT_BTC_FROM_ADDRESSES = 'tb1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3q0sl5k7';
    ok(!btcCheck.enabled() && /PAYOUT_BTC_FROM_ADDRESSES/.test(btcCheck.setupProblem()), 'a testnet payout wallet is refused');
    process.env.PAYOUT_BTC_FROM_ADDRESSES = WALLET;
    process.env.BTC_PRICE_SOURCES = 'coinbase';
    ok(!btcCheck.enabled() && /two/.test(btcCheck.setupProblem()), 'at least two price sources');
    process.env.BTC_PRICE_SOURCES = 'coinbase,madeup';
    ok(!btcCheck.enabled(), 'only known price sources');
    delete process.env.BTC_PRICE_SOURCES;
    process.env.NODE_ENV = 'production';
    ok(!btcCheck.configured(), 'in production the APIs must be https');
    eq(btcCheck.sourceUrl('coinbase'), btcCheck.PRICE_SOURCES.coinbase.url, 'and test price addresses are ignored');
    delete process.env.NODE_ENV;
    for (const [v, want] of [['', 3], ['1', 3], ['2', 3], ['6', 6], ['x', 3]]) { process.env.BTC_MIN_CONFIRMATIONS = v; eq(btcCheck.minConfirmations(), want, 'BTC_MIN_CONFIRMATIONS=' + JSON.stringify(v) + ' → ' + want); }
    delete process.env.BTC_MIN_CONFIRMATIONS;
    for (const [v, want] of [['', 24], ['0', 24], ['2', 2], ['100', 24]]) { process.env.BTC_RATE_LOCK_HOURS = v; eq(btcCheck.rateLockMs(), want * 3600000, 'BTC_RATE_LOCK_HOURS=' + JSON.stringify(v)); }
    delete process.env.BTC_RATE_LOCK_HOURS;
    // USDT is unchanged: still off here, and its own settings decide it.
    ok(!cash.PAYOUTS.manual_usdt.enabled(), 'manual USDT stays off (its own switches)');
  }
  // ---------------- A2. addresses ----------------
  {
    const db = world();
    for (const bad of ['tb1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3q0sl5k7', 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyv', '0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed', 'bc1Qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu']) ok(cash.setPayoutDestination(db, U(db, ALPHA), { provider: 'manual_btc', account: bad }).error, 'refused: ' + bad.slice(0, 14));
    ok(/payout wallet/.test(cash.setPayoutDestination(db, U(db, ALPHA), { provider: 'manual_btc', account: WALLET }).error || ''), 'the payout wallet itself is refused');
    const d = cash.setPayoutDestination(db, U(db, ALPHA), { provider: 'manual_btc', account: 'BC1QCR8TE4KR609GCAWUTMRZA0J4XV80JY8Z306FYU'.replace('CR8TE', 'CR8TE') });
    ok(/payout wallet/.test(d.error || ''), 'in capitals too');
    const ok1 = cash.setPayoutDestination(db, U(db, ALPHA), { provider: 'manual_btc', label: 'Bitcoin (BTC)', account: PLAYER_ADDR.toUpperCase() });
    eq([ok1.destination.account, ok1.destination.accountHint, Boolean(ok1.destination.verifiedAt)], [PLAYER_ADDR, 'bc1p5c…drcr', true], 'stored in small letters, verified by its checksum');
    for (const a of ['1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa', '3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy', 'bc1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3qccfmv3']) eq(btc.addressProblem(a), '', 'valid: ' + a.slice(0, 10));
    eq([btc.satsFor(1700, 6700000), btc.btcText(25373), btc.centsFor(1500, 6700000)], [25373, '0.00025373', 101], 'whole satoshis, rounded half up; fees rounded up');
  }
  // ---------------- A3. price, quote and lock ----------------
  {
    const c = chain(), px = prices(), f = fetchFor(c, px);
    const r = await btcCheck.refreshPrice({ fetchImpl: f });
    eq([r.ok, r.price.usdPerBtcCents, r.price.sources.map((s) => s.name)], [true, 6705000, ['coinbase', 'kraken']], 'two sources within 1%: their average');
    px.kraken = 6900000;
    ok(/disagree/.test((await btcCheck.refreshPrice({ fetchImpl: f })).error || ''), 'sources more than 1% apart: refused');
    px.kraken = 6710000; px.down.add('kraken');
    ok(/kraken/.test((await btcCheck.refreshPrice({ fetchImpl: f })).error || ''), 'a source that does not answer: refused');
    px.down.clear();
    ok(btcCheck.price(), 'the last good price is used while fresh');
    ok(!btcCheck.price(Date.now() + 4 * MIN), 'and never once older than 3 minutes');
    const db = world();
    btcCheck.setPriceForTests(priceNow(6700000));
    const q = btcPayout.issueQuote(U(db, ALPHA));
    eq(btcPayout.readQuote(U(db, ALPHA), q.token).usdPerBtcCents, 6700000, 'the signed quote reads back');
    ok(/could not be checked/.test(btcPayout.readQuote(U(db, BRAVO), q.token).error || ''), 'another player cannot use it');
    const [body, mac] = q.token.split('.');
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url')), p: 1000000 })).toString('base64url') + '.' + mac;
    ok(/could not be checked/.test(btcPayout.readQuote(U(db, ALPHA), forged).error || ''), 'a changed price is refused');
    ok(/expired/.test(btcPayout.readQuote(U(db, ALPHA), q.token, Date.now() + 11 * MIN).error || ''), 'held 10 minutes only');
    btcCheck.setPriceForTests(null);
    eq(btcPayout.issueQuote(U(db, ALPHA)), null, 'no price, no quote (the Wallet pauses Bitcoin withdrawals)');
    // A withdrawal to a Bitcoin address needs the quote, and locks it.
    btcCheck.setPriceForTests(priceNow(6700000));
    cash.setPayoutDestination(db, U(db, ALPHA), { provider: 'manual_btc', label: 'Bitcoin (BTC)', account: PLAYER_ADDR });
    U(db, ALPHA).payoutDestinations.forEach((d) => { d.replacedId = null; });
    ok(/price .* missing/.test(cash.requestWithdrawal(db, U(db, ALPHA), 2000, { requestKey: 'k0' }).error || ''), 'no quote: refused');
    const w = btcWithdrawal(db, ALPHA);
    eq([w.status, w.payoutCents, w.btc.sats, w.btc.usdPerBtcCents], ['approved', 1700, 25373, 6700000], '$20 → $3 fee (unchanged) → $17 = 0.00025373 BTC at $67,000');
    ok(Math.abs(Date.parse(w.btc.lockedUntil) - Date.now() - 24 * 3600000) < 5000, 'locked for 24 hours');
    books(db, 'A3');
  }
  // ---------------- A4. a normal payout ----------------
  const setup = () => {
    const db = world(), c = chain(), px = prices();
    const fetchImpl = fetchFor(c, px);
    const job = (nowMs = Date.now()) => btcPayout.verify(() => db, () => {}, { fetchImpl, nowMs });
    const coin = c.fund(WALLET, 500000);
    return { db, c, px, job, coin };
  };
  const pay = (c, coin, sats, extra = {}) => c.tx({ inputs: [coin.txid + ':0'], outputs: [[PLAYER_ADDR, sats], [WALLET, 500000 - sats - 400]], fee: 400, ...extra });
  {
    const { db, c, job, coin } = setup();
    const w = btcWithdrawal(db, ALPHA);
    ok(/Only the owner/.test(btcPayout.start(db, U(db, BRAVO), w.id).error), 'only the owner pays out');
    ok(cash.startManualPayout(db, U(db, OWNER), w.id).error && w.status === 'approved', 'the USDT steps refuse a Bitcoin withdrawal');
    const s = btcPayout.start(db, U(db, OWNER), w.id);
    ok(s.ok && !s.preparing, 'started within the lock');
    eq([w.status, w.manualPayout.phase, w.manualPayout.sats, w.manualPayout.address], ['processing', 'send', 25373, PLAYER_ADDR], 'send exactly 0.00025373 BTC to the saved address');
    ok(cash.cancelWithdrawal(db, U(db, ALPHA), w.id).error, 'the player can no longer cancel it');
    ok(/64 letters/.test(btcPayout.confirm(db, U(db, OWNER), w.id, { txid: '0x' + 'a'.repeat(64) }).error), 'a transaction id is 64 hex characters, no 0x');
    const t = pay(c, coin, 25373, { rbf: true });
    ok(btcPayout.confirm(db, U(db, OWNER), w.id, { txid: t.txid.toUpperCase() }).ok, 'the owner records the transaction');
    ok(btcPayout.confirm(db, U(db, OWNER), w.id, { txid: t.txid }).ok && w.manualPayout.attempts.length === 1, 'recording it twice keeps one attempt');
    await job();
    ok(w.status === 'processing' && /mempool.*RBF/.test(w.manualPayout.verification.reason), 'in the mempool: pending (and replaceable): ' + w.manualPayout.verification.reason);
    eq(w.manualPayout.attempts[0].inputs, [coin.txid + ':0'], 'its coins are remembered');
    c.mine(t.txid);
    await job();
    eq([w.status, w.manualPayout.verification.reason], ['processing', '1 of 3 confirmations.'], 'mined: waiting for 3 confirmations');
    c.advance(2);
    c.apis[1].lag = 1;
    await job();
    ok(w.status === 'processing' && /2 of 3/.test(w.manualPayout.verification.reason), 'an API that lags counts with its own (lower) height');
    c.apis[1].lag = 0;
    eq(await job(), 1, 'verified');
    eq([w.status, w.payoutRef, w.manualPayout.networkFeeSats, w.actualFeeCents], ['completed', t.txid, 400, btc.centsFor(400, 6700000)], 'paid; the network fee (400 sats) is TokenBlox\'s cost');
    const e = journal.journal(db).filter((x) => x.kind === 'payout_completed' && x.refs.withdrawalId === w.id);
    eq(e.map((x) => [x.refs.payoutRef, x.refs.network, x.refs.asset, x.refs.sats]), [[t.txid, 'bitcoin', 'BTC', 25373]], 'the journal entry carries the transaction id and amount');
    eq(await job(), 0, 'a second run does nothing');
    eq(journal.balance(db, 'payout:in_flight'), 0, 'nothing left in flight');
    ok((db.auditLog || []).some((x) => x.action === 'withdrawal_btc_verified' && x.targetId === w.id), 'audited');
    books(db, 'A4');
  }
  // ---------------- A5. lock ran out: priced again ----------------
  {
    const { db, c, px, job, coin } = setup();
    const w = btcWithdrawal(db, ALPHA);
    w.btc.lockedUntil = new Date(Date.now() - 1000).toISOString();
    const s = btcPayout.start(db, U(db, OWNER), w.id);
    ok(s.ok && s.preparing && w.manualPayout.phase === 'preparing', 'past the lock: priced again before anything is sent');
    ok(/being priced/.test(btcPayout.confirm(db, U(db, OWNER), w.id, { txid: 'a'.repeat(64) }).error), 'nothing can be recorded while it is priced');
    btcCheck.setPriceForTests(null);
    px.down.add('kraken');
    await job();
    ok(w.manualPayout.phase === 'preparing' && /not available/.test(w.manualPayout.prepareProblem), 'no agreed price: still waiting');
    px.down.clear(); px.coinbase = 7000000; px.kraken = 7000000;
    await job();
    eq([w.manualPayout.phase, w.manualPayout.sats, w.manualPayout.rateFrom, w.payoutCents], ['send', btc.satsFor(1700, 7000000), 'repriced', 1700], 'priced at today\'s $70,000: fewer BTC, same dollars');
    ok((db.notifications || []).some((n) => n.userId === ALPHA.id && /Bitcoin amount updated/.test(n.title)), 'the player is told the new BTC amount');
    const t = pay(c, coin, w.manualPayout.sats); c.mine(t.txid); c.advance(3);
    btcPayout.confirm(db, U(db, OWNER), w.id, { txid: t.txid });
    eq(await job(), 1, 'paid at the new amount');
    books(db, 'A5');
  }
  // ---------------- A5b. owner final settlement in Bitcoin: no price held yet ----------------
  {
    const { db } = setup();
    btcCheck.setPriceForTests(priceNow(6700000));
    const d = cash.setPayoutDestination(db, U(db, ALPHA), { provider: 'manual_btc', label: 'Bitcoin (BTC)', account: PLAYER_ADDR });
    assert.ok(d.ok, JSON.stringify(d));
    U(db, ALPHA).bannedAt = new Date().toISOString();
    const r = cash.ownerFinalSettlement(db, U(db, OWNER), U(db, ALPHA), 3000, 'Paying out the legitimate balance', { legalConfirm: true });
    ok(r.ok && r.withdrawal.btc && r.withdrawal.btc.sats == null, 'a Bitcoin final settlement holds no price: ' + JSON.stringify(r.error || r.withdrawal.btc));
    const page = require('../lib/v9html').walletPage(db, U(db, ALPHA));
    ok(!page.includes('0.00000000 BTC') && page.includes('BTC, priced when sent'), 'the player\'s wallet says it is priced when sent, never "0.00000000 BTC" (final review, October 2026)');
  }
  // ---------------- A6. rejections ----------------
  {
    const { db, c, job, coin } = setup();
    const w = btcWithdrawal(db, ALPHA);
    btcPayout.start(db, U(db, OWNER), w.id);
    const cases = [
      ['the wrong amount', () => c.tx({ inputs: [coin.txid + ':0'], outputs: [[PLAYER_ADDR, 25000], [WALLET, 474600]], fee: 400 }), /not exactly 0\.00025373/],
      ['coins that are not the payout wallet\'s', () => { const f = c.fund(OTHER, 100000); return c.tx({ inputs: [f.txid + ':0'], outputs: [[PLAYER_ADDR, 25373], [OTHER, 74227]], fee: 400 }); }, /not from the payout wallet/],
      ['another recipient too', () => c.tx({ inputs: [coin.txid + ':0'], outputs: [[PLAYER_ADDR, 25373], [OTHER, 1000], [WALLET, 473227]], fee: 400 }), /neither the player nor the payout wallet/]
    ];
    for (const [what, make, why] of cases) {
      const t = make(); c.mine(t.txid); c.advance(3);
      btcPayout.confirm(db, U(db, OWNER), w.id, { txid: t.txid });
      await job();
      ok(w.status === 'processing' && !w.manualPayout.claim && why.test(w.manualPayout.verification.reason), 'rejected: ' + what);
    }
    ok((db.securityEvents || db.security?.events || []).length >= 0 && (db.notifications || []).some((n) => /did not check out/.test(n.title || '')), 'the owner is alerted');
    // A transaction mined long before the request belongs to something else.
    const old = c.fund(PLAYER_ADDR, 25373);
    c.txs.get(old.txid).vin[0].prevout.scriptpubkey_address = WALLET; // looks like the wallet's, but old
    c.txs.get(old.txid).status.block_time = Math.floor((Date.now() - 5 * DAY) / 1000);
    btcPayout.confirm(db, U(db, OWNER), w.id, { txid: old.txid });
    await job();
    ok(/before this withdrawal/.test(w.manualPayout.verification.reason || ''), 'an old transaction is rejected');
    // An id already recorded for another payout cannot be reused.
    const w2 = btcWithdrawal(db, BRAVO);
    const good = pay(c, coin, 25373); c.mine(good.txid); c.advance(3);
    btcPayout.confirm(db, U(db, OWNER), w.id, { txid: good.txid });
    eq(await job(), 1, 'the right transaction pays it');
    btcPayout.start(db, U(db, OWNER), w2.id);
    ok(/already recorded/.test(btcPayout.confirm(db, U(db, OWNER), w2.id, { txid: good.txid }).error || ''), 'one transaction pays one payout only');
    books(db, 'A6');
  }
  // ---------------- A7. replace-by-fee and double spends ----------------
  {
    const { db, c, job, coin } = setup();
    const w = btcWithdrawal(db, ALPHA);
    btcPayout.start(db, U(db, OWNER), w.id);
    const a = pay(c, coin, 25373, { rbf: true });
    btcPayout.confirm(db, U(db, OWNER), w.id, { txid: a.txid });
    await job();
    // The owner bumps the fee: a replacement spends the same coin; it is mined, the first one dropped.
    const b = c.tx({ inputs: [coin.txid + ':0'], outputs: [[PLAYER_ADDR, 25373], [WALLET, 500000 - 25373 - 2000]], fee: 2000, rbf: true });
    c.mine(b.txid); c.advance(1);
    await job();
    ok(!w.manualPayout.claim && /replaced or double-spent/.test(w.manualPayout.verification.reason) && w.manualPayout.attempts[0].status === 'replaced', 'the replaced transaction is rejected once the replacement is confirmed');
    eq(w.status, 'processing', 'nothing is refunded');
    btcPayout.confirm(db, U(db, OWNER), w.id, { txid: b.txid });
    c.advance(2);
    eq(await job(), 1, 'the replacement pays it');
    eq(w.manualPayout.networkFeeSats, 2000, 'with the replacement\'s fee');
    // Double spend: the payout is still in the mempool when its coin is spent elsewhere.
    const w2 = btcWithdrawal(db, BRAVO);
    btcPayout.start(db, U(db, OWNER), w2.id);
    const coin2 = c.fund(WALLET, 300000);
    const p2 = c.tx({ inputs: [coin2.txid + ':0'], outputs: [[PLAYER_ADDR, 25373], [WALLET, 300000 - 25373 - 400]], fee: 400 });
    btcPayout.confirm(db, U(db, OWNER), w2.id, { txid: p2.txid });
    await job();
    const ds = c.tx({ inputs: [coin2.txid + ':0'], outputs: [[WALLET, 299000]], fee: 1000 });
    c.mine(ds.txid);
    await job();
    ok(!w2.manualPayout.claim && /replaced or double-spent/.test(w2.manualPayout.verification.reason), 'a double-spent payout is rejected');
    eq(w2.status, 'processing', 'and the money stays held (not refunded)');
    books(db, 'A7');
  }
  // ---------------- A8. never found, slow, APIs that disagree or fail ----------------
  {
    const { db, c, job, coin } = setup();
    const w = btcWithdrawal(db, ALPHA);
    btcPayout.start(db, U(db, OWNER), w.id);
    const ghost = crypto.randomBytes(32).toString('hex');
    btcPayout.confirm(db, U(db, OWNER), w.id, { txid: ghost });
    for (let i = 0; i < 3; i++) await job(Date.now() + i * DAY);
    ok(w.status === 'processing' && /not found/.test(w.manualPayout.verification.reason), 'never found: stays pending, never refunded');
    eq((db.notifications || []).filter((n) => /still not confirmed/.test(n.title || '')).length > 0, true, 'after 6 hours the owner is alerted');
    const alerts = (db.notifications || []).filter((n) => /still not confirmed/.test(n.title || '')).length;
    await job(Date.now() + 5 * DAY);
    eq((db.notifications || []).filter((n) => /still not confirmed/.test(n.title || '')).length, alerts, 'once');
    const t = pay(c, coin, 25373);
    btcPayout.confirm(db, U(db, OWNER), w.id, { txid: t.txid });
    c.apis[1].seen.delete(t.txid);
    await job();
    ok(/Only one of the two/.test(w.manualPayout.verification.reason), 'seen by one API only: pending');
    c.mine(t.txid); c.advance(3);
    c.apis[1].hide.add(t.txid);
    await job();
    ok(w.status === 'processing', 'one API hides it even when mined: still pending');
    c.apis[1].hide.clear();
    c.apis[0].down = true;
    await job();
    ok(w.status === 'processing' && /Could not read/.test(w.manualPayout.verification.reason), 'an API that is down: an error, nothing decided');
    c.apis[0].down = false;
    eq(await job(), 1, 'both agree again: paid');
    books(db, 'A8');
  }
  // ---------------- A9. "not sent" ----------------
  {
    const { db, c, job, coin } = setup();
    const w = btcWithdrawal(db, ALPHA);
    btcPayout.start(db, U(db, OWNER), w.id);
    ok(/10 characters/.test(btcPayout.fail(db, U(db, OWNER), w.id, 'no').error), 'a reason is required');
    const a = pay(c, coin, 25373);
    btcPayout.confirm(db, U(db, OWNER), w.id, { txid: a.txid });
    ok(/being checked/.test(btcPayout.fail(db, U(db, OWNER), w.id, 'Changed my mind about it').error), '"not sent" is refused while a claim is checked');
    // A recorded transaction that was never read from Bitcoin: its coins are unknown, so a "not sent"
    // can never be proven (fail closed), whatever the wallet shows.
    {
      const probe = structuredClone(w);
      probe.manualPayout.verification = { state: 'rejected' }; delete probe.manualPayout.claim;
      probe.manualPayout.attempts = [{ txHash: 'ab'.repeat(32), status: 'rejected', inputs: [] }];
      probe.manualPayout.address = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq'; // another player
      probe.id = 'wd_' + 'f'.repeat(16); probe.manualPayout.notSent = { by: OWNER.id, at: new Date().toISOString(), why: 'never read from Bitcoin', state: 'checking' };
      db.finance.withdrawals.push(probe);
      await job();
      eq(probe.manualPayout.notSent.state, 'unprovable', 'a recorded transaction never read from Bitcoin: "not sent" is never proven');
      db.finance.withdrawals.splice(db.finance.withdrawals.indexOf(probe), 1);
    }
    await job(); // the job reads the attempt while it waits in the mempool: its coins are recorded
    ok((w.manualPayout.attempts.find((x) => x.txHash === a.txid).inputs || []).includes(coin.txid + ':0'), 'the attempt\'s coins are recorded from Bitcoin');
    // The attempt never confirms and is evicted; the owner says nothing went out.
    c.apis.forEach((x) => x.seen.delete(a.txid));
    w.manualPayout.verification = { state: 'rejected' }; delete w.manualPayout.claim; // as after a rejection
    ok(btcPayout.fail(db, U(db, OWNER), w.id, 'The transaction never went out').ok, 'recorded');
    const t0 = Date.now();
    await job(t0);
    eq([w.manualPayout.notSent.state, w.manualPayout.notSent.snapshot], ['needs_proof', [coin.txid + ':0']], 'the wallet\'s coin (also the attempt\'s input) must be spent first');
    await job(t0 + 40 * MIN);
    eq(w.status, 'processing', 'time alone never refunds');
    // The owner sends everything in the payout wallet to the wallet itself.
    const sweep = c.tx({ inputs: [coin.txid + ':0'], outputs: [[WALLET, 499000]], fee: 1000 });
    await job(t0 + 41 * MIN);
    ok(/unconfirmed/.test(w.manualPayout.notSent.reason), 'unconfirmed sweep: not yet');
    c.mine(sweep.txid); c.advance(2);
    await job(t0 + 42 * MIN);
    eq(w.manualPayout.notSent.state, 'waiting', 'every coin spent with 3 confirmations: checking again in 5 minutes');
    await job(t0 + 44 * MIN);
    eq(w.status, 'processing', 'not before 5 minutes have passed');
    await job(t0 + 48 * MIN);
    eq([w.status, w.manualPayout.notSent.state], ['processing', 'review'], 'second matching check: never refunded automatically, it waits for the owner');
    eq(cash.cashBalances(db, ALPHA.id).available, 8000, 'the $20 stays held');
    eq(journal.journal(db).filter((e) => e.kind === 'payout_failed' && e.refs.withdrawalId === w.id).length, 0, 'nothing booked back');
    const { r: refund, at: R } = await ownerRefund(db, job, w);
    ok(refund.ok, 'the owner returns it after checking: ' + (refund.error || ''));
    eq([w.status, w.manualPayout.notSent.state, w.manualPayout.notSent.refundedBy], ['failed', 'refunded', OWNER.id], 'returned by the owner');
    eq(cash.cashBalances(db, ALPHA.id).available, 10000, 'the $20 is back');
    eq(journal.journal(db).filter((e) => e.kind === 'payout_failed' && e.refs.withdrawalId === w.id).length, 1, 'once');
    // The watch: Bitcoin to the player afterwards puts the account on hold.
    const coin3 = c.fund(WALLET, 100000);
    const late = c.tx({ inputs: [coin3.txid + ':0'], outputs: [[PLAYER_ADDR, 25373], [WALLET, 74227]], fee: 400 });
    await job(R + 2 * MIN);
    ok(w.manualPayout.lateTransfer && payments.onHold(db, ALPHA.id), 'Bitcoin reaching the player after the refund: payment hold');
    ok((db.notifications || []).some((n) => /went out after/.test(n.title || '')), 'and the owners are alerted');
    await job(R + 3 * MIN);
    eq((db.auditLog || []).filter((e) => e.action === 'withdrawal_btc_late_transfer_after_refund').length, 1, 'once');
    void late;
    books(db, 'A9');
  }
  {
    // A transfer to the player stops "not sent" for good; an empty wallet needs no sweep.
    const { db, c, job, coin } = setup();
    const w = btcWithdrawal(db, ALPHA);
    btcPayout.start(db, U(db, OWNER), w.id);
    btcPayout.fail(db, U(db, OWNER), w.id, 'Owner says nothing was sent');
    const sneaky = pay(c, coin, 25373);
    const t0 = Date.now();
    await job(t0);
    eq(w.manualPayout.notSent.state, 'blocked', 'a payout wallet transaction to the player (even unconfirmed): stopped');
    c.apis.forEach((x) => x.seen.delete(sneaky.txid));
    await job(t0 + 60 * MIN);
    eq(w.manualPayout.notSent.state, 'blocked', 'and it stays stopped even if the transaction disappears');
    const { db: db2, c: c2, job: job2, coin: coin2 } = setup();
    const w2 = btcWithdrawal(db2, ALPHA);
    btcPayout.start(db2, U(db2, OWNER), w2.id);
    // The wallet was emptied before the request (to anywhere): nothing is left that a payout could spend.
    const empty = c2.tx({ inputs: [coin2.txid + ':0'], outputs: [[OTHER, 499000]], fee: 1000 }); c2.mine(empty.txid, -10, Date.now() - 5 * 3600000);
    btcPayout.fail(db2, U(db2, OWNER), w2.id, 'Nothing was sent, wallet empty');
    await job2(t0); await job2(t0 + 31 * MIN); await job2(t0 + 37 * MIN);
    eq([w2.status, w2.manualPayout.notSent.state, w2.manualPayout.notSent.snapshot], ['processing', 'review', []], 'an empty payout wallet (and nothing to the player): after two checks it waits for the owner');
    ok((await ownerRefund(db2, job2, w2)).r.ok && w2.status === 'failed', 'and the owner can return it');
    books(db2, 'A9b');
  }
  // ---------------- A9c. review findings: what "not sent" must rule out ----------------
  // Phantom keeps a Native SegWit and a Taproot address, each with its own coins. Only listed
  // addresses are "the payout wallet"; everything the proof cannot see blocks the refund.
  const TAPROOT2 = 'bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0'; // a second, unlisted Phantom address
  const sweepSelf = (c, coins, value) => { const t = c.tx({ inputs: coins, outputs: [[WALLET, value]], fee: 600 }); c.mine(t.txid); c.advance(3); return t; };
  {
    // 1. A payout sent from the unlisted second address and recorded: rejected (foreign coins), but it
    //    still pays the player. "Not sent" must never refund while it can be mined.
    const { db, c, job, coin } = setup();
    const w = btcWithdrawal(db, ALPHA);
    btcPayout.start(db, U(db, OWNER), w.id);
    const other = c.fund(TAPROOT2, 400000);
    const t = c.tx({ inputs: [other.txid + ':0'], outputs: [[PLAYER_ADDR, w.manualPayout.sats], [TAPROOT2, 400000 - w.manualPayout.sats - 500]], fee: 500 });
    btcPayout.confirm(db, U(db, OWNER), w.id, { txid: t.txid });
    await job();
    ok(!w.manualPayout.claim && /not from the payout wallet/.test(w.manualPayout.verification.reason) && /Taproot/.test(w.manualPayout.verification.reason), 'rejected: coins from an unlisted address (the message points to the second Phantom address)');
    eq((w.manualPayout.attempts.find((a) => a.txHash === t.txid).inputs || []), [other.txid + ':0'], 'its coins are still recorded');
    btcPayout.fail(db, U(db, OWNER), w.id, 'Nothing was sent from the payout wallet');
    sweepSelf(c, [coin.txid + ':0'], 499400);
    const t0 = Date.now();
    await job(t0 + 31 * MIN); await job(t0 + 37 * MIN); await job(t0 + 45 * MIN);
    ok(w.status === 'processing' && w.manualPayout.notSent.state === 'blocked' && /recorded for this payout, pays the player/.test(w.manualPayout.notSent.reason), 'blocked: a recorded (rejected) transaction still pays the player, even with the listed wallet swept');
    c.mine(t.txid); c.advance(3);
    await job(t0 + 60 * MIN);
    eq([w.status, w.manualPayout.notSent.state], ['processing', 'blocked'], 'and when it is mined the player was paid: never refunded');
    books(db, 'A9c-1');
  }
  {
    // 2. A payment of exactly this payout's amount reaches the player from an address nobody listed
    //    or recorded: it may be this payout. Never refunded.
    const { db, c, job, coin } = setup();
    const w = btcWithdrawal(db, ALPHA);
    btcPayout.start(db, U(db, OWNER), w.id);
    btcPayout.fail(db, U(db, OWNER), w.id, 'Owner says nothing was sent');
    const other = c.fund(TAPROOT2, 400000);
    const t = c.tx({ inputs: [other.txid + ':0'], outputs: [[PLAYER_ADDR, w.manualPayout.sats], [TAPROOT2, 400000 - w.manualPayout.sats - 500]], fee: 500 });
    c.mine(t.txid); c.advance(5);
    sweepSelf(c, [coin.txid + ':0'], 499400);
    const t0 = Date.now();
    await job(t0 + 31 * MIN); await job(t0 + 37 * MIN);
    ok(w.status === 'processing' && /exactly this payout's amount/.test(w.manualPayout.notSent.reason), 'blocked: exactly the payout amount reached the player from an unlisted address');
    // A different amount from someone else (an exchange, a friend) does not stop a proven refund.
    const { db: db2, c: c2, job: job2, coin: coin2 } = setup();
    const w2 = btcWithdrawal(db2, ALPHA);
    btcPayout.start(db2, U(db2, OWNER), w2.id);
    btcPayout.fail(db2, U(db2, OWNER), w2.id, 'Owner says nothing was sent');
    const gift = c2.fund(FOREIGN, 300000);
    const g = c2.tx({ inputs: [gift.txid + ':0'], outputs: [[PLAYER_ADDR, 123456]], fee: 500, from: FOREIGN }); c2.mine(g.txid); c2.advance(3);
    await job2(t0);
    sweepSelf(c2, [coin2.txid + ':0'], 499400);
    await job2(t0 + 31 * MIN); await job2(t0 + 37 * MIN);
    eq([w2.status, w2.manualPayout.notSent.state], ['processing', 'review'], 'a payment of another amount from someone else does not block it: it reaches the owner\'s review');
    books(db2, 'A9c-2');
  }
  {
    // 3. Change (or anything) sent to an address the payout wallet list does not have, after the
    //    request: those coins are out of sight, so the refund is never proven.
    const { db, c, job, coin } = setup();
    const w = btcWithdrawal(db, ALPHA);
    btcPayout.start(db, U(db, OWNER), w.id);
    btcPayout.fail(db, U(db, OWNER), w.id, 'Owner says nothing was sent');
    const moved = c.tx({ inputs: [coin.txid + ':0'], outputs: [[TAPROOT2, 300000], [WALLET, 199400]], fee: 600 }); c.mine(moved.txid); c.advance(4);
    const t0 = Date.now();
    await job(t0 + 31 * MIN); await job(t0 + 37 * MIN);
    ok(w.status === 'processing' && w.manualPayout.notSent.state === 'blocked' && w.manualPayout.notSent.unexplained && /neither the payout wallet nor a recorded payout/.test(w.manualPayout.notSent.reason), 'blocked: the payout wallet sent coins to an unlisted address after the request');
    ok((db.notifications || []).some((n) => /refund was stopped/.test(n.title || '')), 'the owner is alerted');
    books(db, 'A9c-3');
  }
  {
    // 4. Changing coins: a coin that arrived before the first check must be spent too; one that
    //    arrives after it cannot be in an earlier signed transaction and is not required.
    const { db, c, job, coin } = setup();
    const w = btcWithdrawal(db, ALPHA);
    btcPayout.start(db, U(db, OWNER), w.id);
    const early = c.fund(WALLET, 70000);
    btcPayout.fail(db, U(db, OWNER), w.id, 'Owner says nothing was sent');
    const t0 = Date.now();
    await job(t0);
    eq(w.manualPayout.notSent.snapshot.slice().sort(), [coin.txid + ':0', early.txid + ':0'].sort(), 'the snapshot holds every coin present at the first check');
    sweepSelf(c, [coin.txid + ':0'], 499400);
    await job(t0 + 31 * MIN); await job(t0 + 37 * MIN);
    ok(w.status === 'processing' && w.manualPayout.notSent.state === 'needs_proof', 'one coin left unspent: no refund');
    sweepSelf(c, [early.txid + ':0'], 69400);
    c.fund(WALLET, 50000); // arrives after the snapshot, stays unspent
    await job(t0 + 41 * MIN); await job(t0 + 47 * MIN);
    eq([w.status, w.manualPayout.notSent.state], ['processing', 'review'], 'all snapshot coins swept: ready for the owner; a later coin is not required');
    books(db, 'A9c-4');
  }
  {
    // 5. A sweep that is mined but replaced: a "proven" state is never kept from a reorganised or
    //    still shallow chain. Confirmations are counted on both APIs.
    const { db, c, job, coin } = setup();
    const w = btcWithdrawal(db, ALPHA);
    btcPayout.start(db, U(db, OWNER), w.id);
    btcPayout.fail(db, U(db, OWNER), w.id, 'Owner says nothing was sent');
    const t0 = Date.now();
    await job(t0); // first check: the snapshot (the owner sweeps after it, as the guide says)
    const sw = c.tx({ inputs: [coin.txid + ':0'], outputs: [[WALLET, 499400]], fee: 600, rbf: true });
    await job(t0 + 31 * MIN);
    eq(w.manualPayout.notSent.state, 'needs_proof', 'an unconfirmed sweep (replaceable) proves nothing');
    c.mine(sw.txid); c.advance(1);
    c.apis[1].lag = 2;
    await job(t0 + 37 * MIN); await job(t0 + 43 * MIN);
    eq([w.status, w.manualPayout.notSent.state], ['processing', 'needs_proof'], 'one API still behind: not enough confirmations on both, no refund');
    c.apis[1].lag = 0; c.advance(2);
    await job(t0 + 49 * MIN); await job(t0 + 55 * MIN);
    eq([w.status, w.manualPayout.notSent.state], ['processing', 'review'], 'confirmed deep on both APIs: ready for the owner (still not refunded)');
    books(db, 'A9c-5');
  }
  // ---------------- A9d. the owner's decision: never automatic, every safeguard ----------------
  {
    const { db, c, job, coin } = setup();
    const w = btcWithdrawal(db, ALPHA);
    btcPayout.start(db, U(db, OWNER), w.id);
    btcPayout.fail(db, U(db, OWNER), w.id, 'Owner says nothing was sent');
    const t0 = Date.parse(w.manualPayout.notSent.at);
    await job(t0);
    sweepSelf(c, [coin.txid + ':0'], 499400);
    await job(t0 + 31 * MIN); await job(t0 + 37 * MIN);
    const ns = w.manualPayout.notSent;
    eq(ns.state, 'review', 'evidence complete: waiting for the owner');
    {
      const page = require('../lib/financehtml').financePage(db, U(db, OWNER), {});
      const form = (page.match(new RegExp('<form[^>]*/btc-payouts/' + w.id + '/refund"[\\s\\S]*?</form>')) || [''])[0];
      ok(/waiting for your decision/.test(page) && /Nothing is returned automatically/.test(page), 'Admin → Finance shows the payout waiting for the owner\'s decision');
      ok(form.includes('name="evidence" value="' + ns.provenKey + '"') && form.includes(btcPayout.refundSentence(w)) && /Possible from/.test(page) && /type="submit"[^>]*disabled/.test(form), 'the refund form carries the evidence and the sentence, and is locked during the first 24 hours');
    }
    const inFlight = journal.balance(db, 'payout:in_flight');
    // The job never moves the money, however long it runs.
    for (const d of [1, 2, 7, 30]) await job(t0 + d * DAY);
    eq([w.status, ns.state, journal.balance(db, 'payout:in_flight')], ['processing', 'review', inFlight], 'days of checks: still held, nothing refunded');
    eq((db.auditLog || []).filter((e) => e.action === 'withdrawal_btc_not_sent_review').length, 1, 'the review is logged once');
    ok((db.notifications || []).some((n) => /needs your decision/.test(n.title || '')), 'the owners are alerted');
    eq(journal.journal(db).filter((e) => e.kind === 'payout_failed').length, 0, 'no refund booked');
    // Every safeguard, each on its own.
    const base = () => ({ sentence: btcPayout.refundSentence(w), reason: OWNER_REASON, evidence: ns.provenKey });
    const at = t0 + btcPayout.REVIEW_MIN_MS + 2 * MIN;
    await job(at);
    const tryRefund = (who, extra, when = at) => btcPayout.refundNotSent(db, U(db, who), w.id, { ...base(), ...extra }, when);
    ok(/Only the owner/.test(tryRefund(ALPHA, {}).error || ''), 'only the owner');
    ok(/sentence exactly/.test(tryRefund(OWNER, { sentence: 'no bitcoin was sent for ' + w.id }).error || ''), 'the exact sentence (case and all)');
    ok(/at least 20/.test(tryRefund(OWNER, { reason: 'checked it' }).error || ''), 'a real reason');
    ok(/changed since you opened/.test(tryRefund(OWNER, { evidence: 'x'.repeat(24) }).error || ''), 'the evidence the owner looked at');
    ok(/older than 15 minutes/.test(tryRefund(OWNER, {}, at + 20 * MIN).error || ''), 'evidence older than 15 minutes is refused');
    // Not before 24 hours after "not sent", even with fresh evidence.
    {
      const { db: dbE, c: cE, job: jobE, coin: coinE } = setup();
      const wE = btcWithdrawal(dbE, ALPHA);
      btcPayout.start(dbE, U(dbE, OWNER), wE.id);
      btcPayout.fail(dbE, U(dbE, OWNER), wE.id, 'Owner says nothing was sent');
      const e0 = Date.parse(wE.manualPayout.notSent.at);
      await jobE(e0); sweepSelf(cE, [coinE.txid + ':0'], 499400); await jobE(e0 + 31 * MIN); await jobE(e0 + 37 * MIN);
      eq(wE.manualPayout.notSent.state, 'review', 'ready for review');
      ok(/at the earliest 24 hours/.test(btcPayout.refundNotSent(dbE, U(dbE, OWNER), wE.id, { sentence: btcPayout.refundSentence(wE), reason: OWNER_REASON, evidence: wE.manualPayout.notSent.provenKey }, e0 + 37 * MIN).error || ''), 'not before 24 hours after "not sent"');
      // A failed Bitcoin read keeps the review but its evidence goes stale.
      cE.apis[0].down = true;
      await jobE(e0 + DAY + 10 * MIN); await jobE(e0 + DAY + 30 * MIN);
      ok(wE.manualPayout.notSent.state === 'review' && wE.manualPayout.notSent.checkError, 'a failed read keeps the review open');
      ok(/last Bitcoin check failed/.test(btcPayout.refundNotSent(dbE, U(dbE, OWNER), wE.id, { sentence: btcPayout.refundSentence(wE), reason: OWNER_REASON, evidence: wE.manualPayout.notSent.provenKey }, e0 + DAY + 30 * MIN).error || ''), 'but nothing can be returned until a fresh check');
      cE.apis[0].down = false;
      // Bitcoin to the player shows up during the review: stopped for good, nothing can be returned.
      const coinF = cE.fund(WALLET, 90000);
      cE.tx({ inputs: [coinF.txid + ':0'], outputs: [[PLAYER_ADDR, wE.manualPayout.sats], [WALLET, 90000 - wE.manualPayout.sats - 500]], fee: 500 });
      await jobE(e0 + DAY + 40 * MIN);
      eq([wE.status, wE.manualPayout.notSent.state], ['processing', 'blocked'], 'Bitcoin to the player during the review: stopped');
      ok(/do not show that nothing can still be paid/.test(btcPayout.refundNotSent(dbE, U(dbE, OWNER), wE.id, { sentence: btcPayout.refundSentence(wE), reason: OWNER_REASON, evidence: wE.manualPayout.notSent.provenKey }, e0 + DAY + 40 * MIN).error || ''), 'and the owner cannot return it');
      books(dbE, 'A9d-early');
    }
    // A recorded transaction (the owner found the payout): nothing can be returned while it is checked.
    {
      const { db: dbT, c: cT, job: jobT, coin: coinT } = setup();
      const wT = btcWithdrawal(dbT, ALPHA);
      btcPayout.start(dbT, U(dbT, OWNER), wT.id);
      btcPayout.fail(dbT, U(dbT, OWNER), wT.id, 'Owner says nothing was sent');
      const e0 = Date.parse(wT.manualPayout.notSent.at);
      await jobT(e0); sweepSelf(cT, [coinT.txid + ':0'], 499400); await jobT(e0 + 31 * MIN); await jobT(e0 + 37 * MIN);
      const evidence = wT.manualPayout.notSent.provenKey;
      const found = pay(cT, cT.fund(WALLET, 80000), wT.manualPayout.sats);
      ok(btcPayout.confirm(dbT, U(dbT, OWNER), wT.id, { txid: found.txid }).ok, 'the owner records the transaction instead');
      ok(/being checked on Bitcoin/.test(btcPayout.refundNotSent(dbT, U(dbT, OWNER), wT.id, { sentence: btcPayout.refundSentence(wT), reason: OWNER_REASON, evidence }, e0 + DAY + MIN).error || ''), 'no refund while it is checked');
      books(dbT, 'A9d-claim');
    }
    eq([w.status, journal.journal(db).filter((e) => e.kind === 'payout_failed').length], ['processing', 0], 'every refused attempt left the money held');
    // All conditions met: returned once.
    const done = tryRefund(OWNER, {});
    ok(done.ok, 'the owner returns it: ' + (done.error || ''));
    eq([w.status, ns.state, ns.decision.by, ns.decision.evidence], ['failed', 'refunded', OWNER.id, base().evidence], 'the decision records who, when and on what evidence');
    ok(/This withdrawal is failed/.test(tryRefund(OWNER, {}).error || ''), 'a second click is refused');
    eq(journal.journal(db).filter((e) => e.kind === 'payout_failed' && e.refs.withdrawalId === w.id).length, 1, 'booked once');
    eq((db.auditLog || []).filter((e) => e.action === 'withdrawal_btc_not_sent_refunded' && e.actorUserId === OWNER.id && e.reason === OWNER_REASON).length, 1, 'audited with the owner and the reason');
    books(db, 'A9d');
  }
  // ---------------- A9e. a failed check withdraws the evidence at once ----------------
  // Review finding: a successful check, then an API failure moments later, must not leave the earlier
  // (still recent) evidence usable. A new successful check is required first.
  {
    const { db, c, job, coin } = setup();
    const w = btcWithdrawal(db, ALPHA);
    btcPayout.start(db, U(db, OWNER), w.id);
    btcPayout.fail(db, U(db, OWNER), w.id, 'Owner says nothing was sent');
    const t0 = Date.parse(w.manualPayout.notSent.at);
    await job(t0); sweepSelf(c, [coin.txid + ':0'], 499400); await job(t0 + 31 * MIN); await job(t0 + 37 * MIN);
    const ns = w.manualPayout.notSent;
    eq(ns.state, 'review', 'ready for the owner');
    const T = t0 + btcPayout.REVIEW_MIN_MS + 10 * MIN;
    const args = () => ({ sentence: btcPayout.refundSentence(w), reason: OWNER_REASON, evidence: ns.provenKey });
    const journalBefore = journal.journal(db).length, inFlight = journal.balance(db, 'payout:in_flight');
    // 1. A successful verification.
    await job(T);
    ok(ns.state === 'review' && ns.lastProvenAt === new Date(T).toISOString() && !ns.checkError, 'a successful check at T');
    // 2. The API fails right after it.
    c.apis[1].down = true;
    await job(T + 20 * 1000);
    // 3. A refund within a minute of the successful check is refused, and nothing moves.
    const refused = btcPayout.refundNotSent(db, U(db, OWNER), w.id, args(), T + 50 * 1000);
    ok(/last Bitcoin check failed/.test(refused.error || ''), 'refund 50 seconds after a successful check, but after a failed one: refused: ' + (refused.error || 'allowed'));
    eq([w.status, journal.journal(db).length, journal.balance(db, 'payout:in_flight')], ['processing', journalBefore, inFlight], 'nothing moved');
    ok(ns.state === 'review' && ns.checkError && ns.lastProvenAt === null, 'an API failure 20 seconds later withdraws the evidence (the review stays open)');
    // The failure is enforced in the backend even if the evidence time were still set (a stale page).
    ns.lastProvenAt = new Date(T).toISOString();
    ok(/last Bitcoin check failed/.test(btcPayout.refundNotSent(db, U(db, OWNER), w.id, args(), T + 55 * 1000).error || ''), 'a recorded failure alone blocks the refund');
    ns.lastProvenAt = null;
    // The page offers no usable button while the last check failed.
    {
      const page = require('../lib/financehtml').financePage(db, U(db, OWNER), {});
      const form = (page.match(new RegExp('<form[^>]*/btc-payouts/' + w.id + '/refund"[\\s\\S]*?</form>')) || [''])[0];
      ok(/type="submit"[^>]*disabled/.test(form) && /Waiting for a fresh Bitcoin check/.test(page), 'the page shows the button disabled, waiting for a fresh check');
    }
    // 4. The API recovers; a later failure-free check is required.
    c.apis[1].down = false;
    await job(T + 2 * MIN);
    ok(ns.state === 'review' && !ns.checkError && ns.lastProvenAt === new Date(T + 2 * MIN).toISOString(), 'a new successful check restores the evidence');
    // 5. Allowed only when every safeguard passes.
    ok(/sentence exactly/.test(btcPayout.refundNotSent(db, U(db, OWNER), w.id, { ...args(), sentence: 'yes' }, T + 3 * MIN).error || ''), 'the other safeguards still apply');
    ok(/older than 15 minutes/.test(btcPayout.refundNotSent(db, U(db, OWNER), w.id, args(), T + 2 * MIN + 16 * MIN).error || ''), 'and the 15-minute limit still applies');
    const done = btcPayout.refundNotSent(db, U(db, OWNER), w.id, args(), T + 3 * MIN);
    ok(done.ok && w.status === 'failed', 'with a new successful check and every safeguard: returned: ' + (done.error || ''));
    eq(ns.decision.lastProvenAt, new Date(T + 2 * MIN).toISOString(), 'the decision records the new check it relied on');
    eq(journal.journal(db).filter((e) => e.kind === 'payout_failed' && e.refs.withdrawalId === w.id).length, 1, 'booked once');
    books(db, 'A9e');
  }
  // ---------------- A10. one at a time; USDT untouched; duplicate job runs ----------------
  {
    const { db, c, job, coin } = setup();
    const w1 = btcWithdrawal(db, ALPHA), w2 = btcWithdrawal(db, BRAVO);
    ok(btcPayout.start(db, U(db, OWNER), w1.id).ok, 'first BTC payout');
    ok(/not resolved yet/.test(btcPayout.start(db, U(db, OWNER), w2.id).error || ''), 'one BTC payout at a time');
    const t = pay(c, coin, 25373); c.mine(t.txid); c.advance(3);
    btcPayout.confirm(db, U(db, OWNER), w1.id, { txid: t.txid });
    const [r1, r2] = await Promise.all([job(), job()]);
    eq([r1 + r2, journal.journal(db).filter((e) => e.kind === 'payout_completed').length], [1, 1], 'two job runs at once pay it once');
    ok(btcPayout.start(db, U(db, OWNER), w2.id).ok, 'then the next one');
    // With manual USDT set up as well, its steps still refuse a Bitcoin payout.
    Object.assign(process.env, { PAYOUTS_MANUAL_USDT: '1', ETH_RPC_URL: 'http://127.0.0.1:9/eth', PAYOUT_FROM_ADDRESS: '0x' + '11'.repeat(20) });
    eq(cash.payoutMethods().map(([k]) => k).slice(0, 2), ['manual_usdt', 'manual_btc'], 'both methods on: USDT first, then Bitcoin');
    ok(/Bitcoin payout steps/.test(cash.confirmManualPayout(db, U(db, OWNER), w2.id, { txHash: '0x' + 'a'.repeat(64), amountUsdt: '17.00', networkFee: '1' }).error || ''), 'the USDT steps never touch a Bitcoin payout');
    ok(/Bitcoin payout steps/.test(cash.failManualPayout(db, U(db, OWNER), w2.id, 'should not be possible').error || ''), 'nor "not sent" on the USDT side');
    const usdtJob = await cash.verifyManualPayouts(() => db, () => {});
    eq([usdtJob, w2.status, w2.manualPayout.asset], [0, 'processing', 'BTC'], 'the USDT payout job leaves Bitcoin payouts alone');
    for (const k of ['PAYOUTS_MANUAL_USDT', 'ETH_RPC_URL', 'PAYOUT_FROM_ADDRESS']) delete process.env[k];
    books(db, 'A10');
  }
  // ---------------- A11. real Bitcoin data (no network) ----------------
  // One real mainnet transaction (block 971084), saved from mempool.space and blockstream.info as
  // each returned it (scripts/fixtures/btc). A single-address wallet like Phantom's: three inputs from
  // one Native SegWit address, the payment, a zero-value OP_RETURN, and change back to the same
  // address. The checks must read both providers' real answers the same way.
  {
    const real = [require('./fixtures/btc/tx-mempool.json'), require('./fixtures/btc/tx-blockstream.json')];
    const SENDER = 'bc1q5zuwkv9sr4qtm44ljc5k874t747jh3ua53ve95', PAID = 'bc1qjn7e2xk99m4g4d4j3hszxqfh4uk585jq5m6dt7';
    const h = real[0].status.block_height, mined = real[0].status.block_time * 1000;
    ok(btcCheck.sameTx(real[0], real[1]), 'both providers report the same transaction');
    const claim = (over = {}) => btcCheck.checkClaim({ txs: real, tips: [h + 2, h + 2], address: PAID, sats: 180000, fromAddrs: [SENDER], notBeforeMs: mined - 60000, minConf: 3, ...over });
    const v = claim();
    eq([v.state, v.detail.confirmations, v.detail.fee, v.detail.inputs.length, v.detail.toPlayerSats], ['verified', 3, 1412, 3, 180000], 'a real payout with change to the same address and an OP_RETURN: verified');
    eq(claim({ tips: [h + 1, h + 2] }).state, 'pending', 'one API a block behind: not yet (2 of 3 on it)');
    eq(claim({ sats: 180001 }).state, 'rejected', 'one satoshi off: rejected');
    ok(/not from the payout wallet/.test(claim({ fromAddrs: [WALLET] }).reason), 'coins from another address: rejected');
    eq(claim({ fromAddrs: [WALLET] }).detail.toPlayerSats, 180000, 'and still recorded as paying the player (so "not sent" cannot refund it)');
    eq(claim({ notBeforeMs: mined + 3 * 3600000 }).state, 'rejected', 'mined before the request: rejected');
    eq(btcCheck.unexplained([real], [SENDER], PAID, [], mined).length, 0, 'paying the player and change to itself: nothing unexplained');
    eq(btcCheck.unexplained([real], [SENDER], PLAYER_ADDR, [], mined).map((x) => x.to[0]), [PAID], 'a payment to someone else that is not a recorded payout: unexplained');
    eq(btcCheck.unexplained([real], [SENDER], PLAYER_ADDR, [real[0].txid], mined).length, 0, 'unless it is a recorded payout');
    eq(btcCheck.exactAmountTo([real], PAID, [180000], mined).map((x) => x.txid), [real[0].txid], 'an exact-amount payment to the player is found whoever sent it');
    eq(btcCheck.exactAmountTo([real], PAID, [179999], mined).length, 0, 'another amount is not');
  }
  console.log('Part A passed (' + checks + ' checks)');

  // ---------------- B. over HTTP on the real server (sandbox money mode) ----------------
  const c = chain(), px = prices();
  const coin = c.fund(WALLET, 500000);
  const stand = http.createServer(async (req, res) => {
    const f = fetchFor(c, px);
    const r = await f('http://127.0.0.1:9' + req.url);
    res.writeHead(r.status, { 'content-type': 'application/json' }); res.end(await r.text());
  });
  await new Promise((r) => stand.listen(0, '127.0.0.1', r));
  const BASE = 'http://127.0.0.1:' + stand.address().port;
  const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-btc-'));
  let child = null;
  const serverErrors = [];
  process.on('exit', () => { if (child && !child.killed) child.kill('SIGKILL'); try { fs.unlinkSync(path.join(SANDBOX, 'node_modules')); } catch {} try { fs.rmSync(SANDBOX, { recursive: true, force: true }); } catch {} });
  for (const item of ['server.js', 'package.json', 'lib', 'public']) fs.cpSync(path.join(APP, item), path.join(SANDBOX, item), { recursive: true });
  fs.mkdirSync(path.join(SANDBOX, 'data'), { recursive: true });
  fs.symlinkSync(path.join(APP, 'node_modules'), path.join(SANDBOX, 'node_modules'), 'junction');
  const sstore = require(path.join(SANDBOX, 'lib', 'store.js'));
  const dbFile = path.resolve(sstore.DB_FILE);
  assert.ok(dbFile.startsWith(SANDBOX + path.sep));
  const seed = sstore.defaultDb();
  seed.users.push(structuredClone(OWNER), structuredClone(ALPHA));
  sstore.normalizeDb(seed);
  require(path.join(SANDBOX, 'lib', 'journal.js')).post(seed, { kind: 'test_setup', idemKey: 'test:setup', refs: {}, lines: [{ account: 'provider:testpay:settled', currency: 'USD', amount: 100000 }, { account: 'player:' + ALPHA.id + ':cash:available', currency: 'USD', amount: -10000 }, { account: 'equity:owner_capital', currency: 'USD', amount: -90000 }] });
  const sauth = require(path.join(SANDBOX, 'lib', 'auth.js'));
  const sessions = { owner: sauth.createSession(seed, OWNER.id, { ip: '127.0.0.1', userAgent: 'btc-smoke' }), alpha: sauth.createSession(seed, ALPHA.id, { ip: '127.0.0.1', userAgent: 'btc-smoke' }) };
  // The owner's two-step codes, set up in the seed.
  const smfa = require(path.join(SANDBOX, 'lib', 'mfa.js'));
  const ownerSeed = seed.users.find((u) => u.id === OWNER.id), setupMfa = smfa.beginSetup(ownerSeed);
  const setupStep = smfa.stepAt();
  assert.ok(!smfa.confirmSetup(ownerSeed, smfa.codeAt(setupMfa.secret, setupStep)).error);
  fs.writeFileSync(dbFile, JSON.stringify(seed, null, 2));
  const PORT = 7700 + Math.floor(Math.random() * 800);
  child = spawn(process.execPath, ['server.js'], { cwd: SANDBOX, stdio: ['ignore', 'ignore', 'pipe'], env: { PATH: process.env.PATH, NODE_ENV: 'development', PORT: String(PORT), LEDGER_SECRET: process.env.LEDGER_SECRET, PF_QUIET_SECURITY_LOG: '1', PF_TEST_NO_COOLDOWNS: '1', PAYOUT_TICK_MS: '1000', PUBLIC_URL: 'https://tokenblox.example', TOKENBLOX_SANDBOX: '1', TESTPAY_WEBHOOK_SECRET: process.env.TESTPAY_WEBHOOK_SECRET, PAYOUTS_MANUAL_BTC: '1', BTC_API_URL: BASE + '/api1', BTC_API_URL_2: BASE + '/api2', PAYOUT_BTC_FROM_ADDRESSES: WALLET, BTC_PRICE_TEST_BASE: BASE + '/prices' } });
  child.stderr.on('data', (d) => { const t = String(d); if (/Error|TypeError|ReferenceError/.test(t) && !/^\{"security"/.test(t)) serverErrors.push(t.slice(0, 600)); });
  const request = (method, p, { who = null, form = null } = {}) => new Promise((resolve, reject) => {
    const body = form ? new URLSearchParams(form).toString() : null;
    const rq = http.request({ host: '127.0.0.1', port: PORT, method, path: p, headers: { ...(who ? { cookie: 'pf_session=' + sessions[who] } : {}), ...(form ? { 'content-type': 'application/x-www-form-urlencoded', origin: 'http://127.0.0.1:' + PORT, 'content-length': Buffer.byteLength(body) } : {}) } }, (res) => { let data = ''; res.setEncoding('utf8'); res.on('data', (x) => { data += x; }); res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location || '', body: data })); });
    rq.on('error', reject); if (body) rq.write(body); rq.end();
  });
  const waitFor = async (fn, ms, what) => { const end = Date.now() + ms; while (Date.now() < end) { try { if (await fn()) return; } catch {} await new Promise((r) => setTimeout(r, 200)); } throw new Error('timed out waiting for ' + what); };
  const live = () => JSON.parse(fs.readFileSync(dbFile, 'utf8'));
  const msgOf = (r) => { try { return decodeURIComponent(new URL(r.location, 'http://x').searchParams.get('msg') || ''); } catch { return ''; } };
  try {
    await waitFor(async () => (await request('GET', '/login')).status === 200, 20000, 'server start');
    // The payout job reads the price within a tick.
    await waitFor(async () => (await request('GET', '/wallet', { who: 'alpha' })).body.includes('value="manual_btc"'), 15000, 'the Bitcoin method on the Wallet');
    const page = await request('GET', '/wallet', { who: 'alpha' });
    ok(page.body.includes('Withdrawals are paid in Bitcoin on the Bitcoin network') && page.body.includes('name="provider" value="manual_btc"'), 'the Wallet offers Bitcoin as a payout method');
    const bad = await request('POST', '/wallet/payout-method', { who: 'alpha', form: { provider: 'manual_btc', account: PLAYER_ADDR, accountConfirm: PLAYER_ADDR.slice(0, -1) + 'x' } });
    ok(/do not match/.test(msgOf(bad)), 'the address is typed twice');
    const saved = await request('POST', '/wallet/payout-method', { who: 'alpha', form: { provider: 'manual_btc', account: PLAYER_ADDR, accountConfirm: PLAYER_ADDR } });
    ok(/saved/.test(msgOf(saved)), 'saved: ' + msgOf(saved));
    await waitFor(async () => /data-btc-price="\d+"/.test((await request('GET', '/wallet', { who: 'alpha' })).body), 15000, 'the BTC price on the withdraw form');
    const form = (await request('GET', '/wallet', { who: 'alpha' })).body;
    const priceC = Number(form.match(/data-btc-price="(\d+)"/)[1]), token = form.match(/name="btcQuote" value="([^"]+)"/)[1];
    eq(priceC, 6705000, 'the page shows the average of both sources ($67,050)');
    ok(/Paid in Bitcoin at \$67,050\.00 per BTC/.test(form) && /network fee is paid by TokenBlox/.test(form), 'the rate and who pays the network fee are shown before confirming');
    const sats = btc.satsFor(1700, priceC);
    const wrong = await request('POST', '/wallet/withdraw', { who: 'alpha', form: { amount: '20', quotedPayoutCents: '1700', btcQuote: token, quotedSats: String(sats + 1), requestKey: 'rk1', acceptWithdrawTerms: '1' } });
    ok(/Bitcoin amount changed/.test(msgOf(wrong)), 'a different BTC figure is refused: ' + msgOf(wrong));
    const forged = await request('POST', '/wallet/withdraw', { who: 'alpha', form: { amount: '20', quotedPayoutCents: '1700', btcQuote: token.slice(0, -2) + 'xx', quotedSats: String(sats), requestKey: 'rk2', acceptWithdrawTerms: '1' } });
    ok(/could not be checked/.test(msgOf(forged)), 'a tampered price is refused');
    const good = await request('POST', '/wallet/withdraw', { who: 'alpha', form: { amount: '20', quotedPayoutCents: '1700', btcQuote: token, quotedSats: String(sats), requestKey: 'rk3', acceptWithdrawTerms: '1' } });
    ok(/Withdrawal requested/.test(msgOf(good)), 'requested: ' + msgOf(good));
    let w = live().finance.withdrawals[0];
    eq([w.status, w.btc.sats, w.btc.usdPerBtcCents], ['approved', sats, priceC], 'the BTC amount the player saw is locked on the withdrawal');
    // The owner: two-step code, then start and record.
    // A code works once: wait for the next 30-second step after the one used to set them up.
    await waitFor(() => smfa.stepAt() > setupStep, 35000, 'a new two-step code');
    const mv = await request('POST', '/admin/finance/mfa/verify', { who: 'owner', form: { code: smfa.codeAt(setupMfa.secret, smfa.stepAt()) } });
    ok(!/wrong|used|expired/i.test(msgOf(mv)), 'two-step code accepted: ' + msgOf(mv));
    const fin = await request('GET', '/admin/finance', { who: 'owner' });
    ok(fin.body.includes('Payouts to send (Bitcoin)') && fin.body.includes(btc.btcText(sats)), 'Admin → Finance lists the Bitcoin payout with its BTC amount');
    ok(!/Payouts to send \(USDT/.test(fin.body) || !fin.body.includes(w.id + '/start" data-confirm="Start this payout? The player can no longer cancel it. Then send exactly'), 'it is not in the USDT list');
    const st = await request('POST', '/admin/finance/btc-payouts/' + w.id + '/start', { who: 'owner', form: {} });
    ok(/Payout started/.test(msgOf(st)), msgOf(st));
    const tx = c.tx({ inputs: [coin.txid + ':0'], outputs: [[PLAYER_ADDR, sats], [WALLET, 500000 - sats - 600]], fee: 600 });
    const rec = await request('POST', '/admin/finance/btc-payouts/' + w.id + '/confirm', { who: 'owner', form: { txid: tx.txid } });
    ok(/Transaction recorded/.test(msgOf(rec)), msgOf(rec));
    eq(live().finance.withdrawals[0].status, 'processing', 'not paid on the id alone');
    c.mine(tx.txid); c.advance(2);
    await waitFor(() => live().finance.withdrawals[0].status === 'completed', 20000, 'the payout job to confirm it');
    w = live().finance.withdrawals[0];
    eq([w.payoutRef, w.manualPayout.networkFeeSats], [tx.txid, 600], 'paid with the transaction id; the fee read from Bitcoin');
    const back = await request('POST', '/admin/finance/btc-payouts/' + w.id + '/refund', { who: 'owner', form: { sentence: btcPayout.refundSentence(w), reason: OWNER_REASON, evidence: 'x' } });
    ok(/is completed, not processing/.test(msgOf(back)) && live().finance.withdrawals[0].status === 'completed', 'the refund route refuses a paid payout: ' + msgOf(back));
    const wallet = await request('GET', '/wallet', { who: 'alpha' });
    ok(wallet.body.includes('mempool.space/tx/' + tx.txid) && wallet.body.includes(btc.btcText(sats) + ' BTC'), 'the player sees the BTC amount and a link to the transaction');
    eq(serverErrors, [], 'no server errors');
  } finally {
    if (child) child.kill('SIGKILL');
    stand.close();
  }
  console.log('TokenBlox BTC payout checks passed (' + checks + ' checks: addresses, price and lock, payout, rejections, RBF, double spend, slow and missing transactions, API disagreement, not sent, watch, HTTP)');
})().catch((err) => { console.error(err); process.exit(1); });
