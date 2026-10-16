'use strict';
// Automatic payouts end to end (lib/autoPayout.js), on local test chains with sandbox money.
// The real payout signer runs as its own process (../privatefrontier-signer), the chains are the
// local stand-in (fake coins; it checks every signature, nonce and coin itself), and the website's
// modules run on an in-memory database. Nothing leaves this machine and data/db.json is never touched.
//   A. Setup: the signer's wallets are pinned; mainnet only with real money (Tether's USDT, chain 1,
//      mainnet Bitcoin addresses, the signer on Railway's private network), test chains only with
//      sandbox money.
//   B. Approved → sent: a withdrawal approved by TokenBlox's existing rules is signed, the money moves
//      to payout:in_flight before broadcast, it is broadcast, checked on the website's own two nodes
//      and marked paid after 12 confirmations; the network fee is booked. A new address is paid at
//      once; amounts above $50 and several payouts a day go out like any other approved withdrawal.
//   C. The existing review decides: a withdrawal in review is not sent until staff approve it, then
//      it goes out with no second approval.
//   D. Payment holds, closed countries, sanctioned or changed addresses (blocked); a stale sanctions
//      list (waits); a hold lifted (sent).
//   E. Never twice: the signer unreachable mid-request, the answer lost after signing, two job runs at
//      once, a broadcast that fails, a fee bump, the payout wallet running low, a conflict (the job
//      stops itself and the signer).
//   F. STOP without a code; ON (owner) starts the signer again; after an anomaly only once the owner
//      acknowledged it on the signer itself.
//   G. Cancellation on chain and a transfer that reverts: the money goes back only through the owner,
//      once the chain and the signer agree nothing was paid.
//   H. Bitcoin: the same flow with the locked BTC amount, two Esplora APIs, 3 confirmations.
//   I. What the owner and the player see; no key or secret anywhere.
//
//   node scripts/autopayout-smoke.js   (needs `npm install` in ../privatefrontier-signer)
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const assert = require('node:assert/strict');

const SIGNER_DIR = path.join(__dirname, '..', '..', 'privatefrontier-signer');
if (!fs.existsSync(path.join(SIGNER_DIR, 'node_modules', '@noble', 'curves'))) {
  const msg = 'autopayout smoke: the payout signer\'s packages are not installed (cd privatefrontier-signer && npm install).';
  if (process.env.CI || process.env.PF_REQUIRE_SIGNER === '1') { console.error(msg); process.exit(1); }
  console.log(msg + ' Skipped.'); process.exit(0);
}
const H = require(path.join(SIGNER_DIR, 'test', 'helpers', 'harness'));
const sbtc = require(path.join(SIGNER_DIR, 'src', 'btc'));
const { secp256k1 } = require(path.join(SIGNER_DIR, 'node_modules', '@noble', 'curves', 'secp256k1'));

process.env.LEDGER_SECRET = process.env.LEDGER_SECRET || 'autopayout-smoke-ledger-key-0123456789ab';
process.env.PF_QUIET_SECURITY_LOG = '1';
process.env.TOKENBLOX_SANDBOX = '1';
process.env.TESTPAY_WEBHOOK_SECRET = 'autopayout-smoke-testpay-0123456789';
for (const k of ['NODE_ENV', 'PAYOUTS_MANUAL_USDT', 'PAYOUTS_MANUAL_BTC', 'ETH_RPC_URL', 'ETH_RPC_URL_2', 'PAYOUT_FROM_ADDRESS', 'BTC_API_URL', 'BTC_API_URL_2', 'PAYOUT_BTC_FROM_ADDRESSES', 'BTC_RATE_LOCK_HOURS', 'NOWPAYMENTS_API_KEY']) delete process.env[k];
process.env.SANCTIONS_CACHE_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tbx-sanctions-')), 'sanctions.json');

let checks = 0;
const ok = (c, m) => { assert.ok(c, m); checks++; console.log('  ok  ' + m); };
const eq = (a, b, m) => { assert.deepEqual(a, b, m); checks++; console.log('  ok  ' + m); };
const DAY = 86400000, HOUR = 3600000, MIN = 60000;
const usd = (c) => '$' + (c / 100).toFixed(2);

(async () => {
  const sanctionedEth = '0x' + crypto.randomBytes(20).toString('hex');
  const w = await H.world({ sanctioned: [sanctionedEth], over: { SIGNER_SANCTIONS_MAX_AGE_HOURS: '168' } });
  let signer = await H.spawnSigner(w.env);
  const net = w.net.url;
  const health = (await H.call(signer.base, w.secret, 'GET', '/v1/health')).json;
  const HOT = health.wallets;
  w.ethereum.fundEth(HOT.eth, 10n ** 18n); w.ethereum.mint(HOT.eth, 1000000000n);
  w.bitcoin.fund(HOT.btc, 600000, sbtc.decodeAddress(HOT.btc, { hrp: 'bcrt', p2pkh: 0x6f, p2sh: 0xc4 }).script.toString('hex'));
  Object.assign(process.env, {
    AUTO_PAYOUTS: '1', AUTO_PAYOUT_NETWORK: 'regtest', SIGNER_URL: signer.base, SIGNER_API_SECRET: w.secret,
    AUTO_PAYOUT_ETH_RPC_URL: net + '/eth', AUTO_PAYOUT_ETH_RPC_URL_2: net + '/eth2', AUTO_PAYOUT_ETH_CHAIN_ID: '31337', AUTO_PAYOUT_USDT_CONTRACT: w.ethereum.contract, AUTO_PAYOUT_ETH_ADDRESS: HOT.eth,
    AUTO_PAYOUT_BTC_API_URL: net + '/btc', AUTO_PAYOUT_BTC_API_URL_2: net + '/btc2', AUTO_PAYOUT_BTC_ADDRESS: HOT.btc,
    BTC_PRICE_TEST_BASE: net + '/price', AUTO_PAYOUT_PRICE_TEST_BASE: net + '/price', SANCTIONS_LIST_URL: net + '/sanctions.csv'
  });

  const store = require('../lib/store');
  const journal = require('../lib/journal');
  const economy = require('../lib/economy');
  const cash = require('../lib/cash');
  const terms = require('../lib/terms');
  const ap = require('../lib/autoPayout');
  const btcPayout = require('../lib/btcPayout');
  const btcCheck = require('../lib/btcCheck');

  const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();
  const person = (n, username, extra = {}) => ({ id: 'usr_00000000000000' + String(n).padStart(2, '0'), username, displayName: username, discordId: '96000000000000' + String(n).padStart(4, '0'), accountStanding: 'good', residency: { code: 'US', setAt: iso(60 * DAY) }, connections: { roblox: { connected: true, userId: String(78500 + n), username: username + 'RBX' } }, createdAt: iso(60 * DAY), ...extra });
  const NAMES = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot', 'Golf', 'Hotel'];
  const db = store.defaultDb();
  db.users = [person(1, 'Boss', { isAdmin: true, staffRole: 'owner' }), ...NAMES.map((n, i) => person(11 + i, n))];
  store.normalizeDb(db);
  economy.ensureLegacyBaseline(db);
  db.settings.countries = { byCountry: { US: { withdrawal: true }, KP: { withdrawal: false } }, unknownSite: true };
  // The withdrawal counters run on real time while this test moves the payout clock by days: allow
  // more withdrawals per day than the defaults (within the owner's allowed ranges).
  db.settings.finance = { ...(db.settings.finance || {}), withdrawPerDayCount: 50, withdrawMaxCents: 40000, withdrawPerDayCents: 1000000, withdrawPerWeekCents: 1000000, withdrawPerMonthCents: 1000000, withdrawMaxPending: 10 };
  journal.post(db, { kind: 'test_setup', idemKey: 'test:setup', refs: {}, lines: [{ account: 'provider:testpay:settled', currency: 'USD', amount: 800000 }, ...NAMES.map((n, i) => ({ account: 'player:' + person(11 + i, n).id + ':cash:available', currency: 'USD', amount: -30000 })), { account: 'equity:owner_capital', currency: 'USD', amount: -800000 + 30000 * NAMES.length }] });
  for (const u of db.users) terms.accept(db, u, 'withdrawals', null);
  const IDS = Object.fromEntries([['Boss', person(1, 'Boss').id], ...NAMES.map((n, i) => [n, person(11 + i, n).id])]);
  const U = (name) => db.users.find((u) => u.id === IDS[name]);
  const OWNER = U('Boss');
  const load = () => db, save = () => {};
  let clock = Date.now();
  const run = (o = {}) => ap.run(load, save, { nowMs: clock, signerTestNow: clock, forceBalances: true, ...o });
  const W = (id) => db.finance.withdrawals.find((x) => x.id === id);
  const avail = (name) => cash.cashBalances(db, U(name).id).available;
  const ethAddr = () => { return require(path.join(SIGNER_DIR, 'src', 'eth')).addressOf(Buffer.from(secp256k1.getPublicKey(secp256k1.utils.randomPrivateKey(), true))); };
  const btcAddr = () => sbtc.p2wpkhAddress(Buffer.from(secp256k1.getPublicKey(secp256k1.utils.randomPrivateKey(), true)), { hrp: 'bcrt' });
  const setUsdt = (name, account) => cash.setPayoutDestination(db, U(name), { provider: 'manual_usdt', label: 'USDT', account });
  const ask = (name, cents, opts = {}) => cash.requestWithdrawal(db, U(name), cents, { requestKey: 'k_' + crypto.randomBytes(4).toString('hex'), ...opts });
  const usdtOf = (a) => w.ethereum.token.get(String(a).toLowerCase()) || 0n;
  const flight = () => (db.finance.withdrawals || []).filter((x) => x.status === 'processing' && x.autoPayout);
  ap.switchOn(db, OWNER, 'Testing automatic payouts on regtest');

  console.log('A. Setup');
  eq(ap.setupProblem(), '', 'configured: regtest, sandbox money, signer, both chains');
  const withEnv = (over, fn) => { const keep = {}; for (const k of Object.keys(over)) { keep[k] = process.env[k]; if (over[k] === null) delete process.env[k]; else process.env[k] = over[k]; } try { return fn(); } finally { for (const [k, v] of Object.entries(keep)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } } };
  ok(/never run in sandbox money mode/.test(withEnv({ AUTO_PAYOUT_NETWORK: 'mainnet' }, () => ap.setupProblem())), 'mainnet in sandbox money mode: refused (dummy Tokens never pay real coins)');
  ok(/only in sandbox money mode/.test(withEnv({ NODE_ENV: 'production' }, () => ap.setupProblem())), 'a test network outside sandbox money mode: refused (real money never pays test coins)');
  // Mainnet with real money: Tether's USDT on chain 1 and mainnet Bitcoin addresses.
  {
    const MAINNET = { AUTO_PAYOUT_NETWORK: 'mainnet', TOKENBLOX_SANDBOX: null, AUTO_PAYOUT_USDT_CONTRACT: null, AUTO_PAYOUT_ETH_CHAIN_ID: null, AUTO_PAYOUT_ETH_ADDRESS: '0x' + '34'.repeat(20), AUTO_PAYOUT_BTC_ADDRESS: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4' };
    const m = withEnv(MAINNET, () => ({ problem: ap.setupProblem(), c: ap.config(), btcNet: ap.btcNetwork(), wallets: ap.mainnetWallets(), bcAddr: cash.PAYOUTS.manual_btc.accountProblem('bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq'), regAddr: cash.PAYOUTS.manual_btc.accountProblem(btcAddr()) }));
    eq([m.problem, m.c.eth.chainId, m.c.eth.contract, m.btcNet, m.wallets.eth, m.wallets.btc], ['', '0x1', require('../lib/usdtCheck').USDT_CONTRACT, 'mainnet', '0x' + '34'.repeat(20), 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4'], 'mainnet with real money: set up, Ethereum chain 1, Tether\'s USDT, Bitcoin mainnet; the reserve check reads both payout wallets');
    eq([m.bcAddr, Boolean(m.regAddr)], ['', true], 'on mainnet players give mainnet Bitcoin addresses; test-network ones are refused');
    ok(/Tether/.test(withEnv({ ...MAINNET, AUTO_PAYOUT_USDT_CONTRACT: w.ethereum.contract }, () => ap.setupProblem())), 'mainnet with any other token contract: refused');
    ok(/must be the signing service/.test(withEnv({ ...MAINNET, NODE_ENV: 'production', SIGNER_URL: 'http://signer.example:8790' }, () => ap.setupProblem())), 'in production the signer must be on Railway\'s private network (or https)');
    eq(withEnv({ ...MAINNET, NODE_ENV: 'production', SIGNER_URL: 'http://payout-signer.railway.internal:8790', AUTO_PAYOUT_ETH_RPC_URL: 'https://eth-mainnet.example/v2/key', AUTO_PAYOUT_ETH_RPC_URL_2: null, AUTO_PAYOUT_BTC_API_URL: 'https://mempool.space/api', AUTO_PAYOUT_BTC_API_URL_2: 'https://blockstream.info/api' }, () => ap.setupProblem()), '', 'production on mainnet: the signer at its Railway private address, https nodes');
  }
  eq(ap.switchOn(db, U('Bravo'), 'A player tries to switch it on').error, 'Only the owner can turn automatic payouts on.', 'only the owner turns it on');
  const alpha = ethAddr();
  setUsdt('Alpha', alpha);
  eq(cash.setPayoutDestination(db, U('Bravo'), { provider: 'manual_usdt', label: 'x', account: HOT.eth }).error, 'That is TokenBlox\'s own payout wallet. Enter your own Ethereum address.', 'the automatic payout wallet can never be a player\'s address');
  ok(/mainnet address/.test(cash.setPayoutDestination(db, U('Bravo'), { provider: 'manual_btc', label: 'x', account: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4' }).error || ''), 'on the test network a mainnet Bitcoin address is refused');
  await run();
  ok(db.finance.autoPayoutStatus.health.ok && db.finance.autoPayoutStatus.balances.eth.usdtUnits === '1000000000', 'the signer is healthy and the wallet balance is read');

  console.log('B. Approved → sent automatically');
  const w1 = ask('Alpha', 2000).withdrawal;
  eq(w1.status, 'approved', '$20 withdrawal approved by the existing checks');
  const inFlightBefore = journal.balance(db, 'payout:in_flight');
  // Count every broadcast: the money must be in payout:in_flight before the first one.
  const seen = [];
  const watch = async (url, o) => { if (/\/eth2?$/.test(String(url)) && o?.body && /eth_sendRawTransaction/.test(o.body)) seen.push(journal.balance(db, 'payout:in_flight')); return fetch(url, o); };
  await run({ fetchImpl: watch });
  eq(W(w1.id).status, 'processing', 'a new address, no waiting and no second approval: signed and processing on the first run');
  ok(seen.length >= 1 && seen.every((b) => b === inFlightBefore - 2000), 'the money was in payout:in_flight before the transaction was broadcast');
  eq(usdtOf(alpha), 17000000n, 'broadcast to both nodes and mined once: exactly $17.00 in USDT (the $20 less the $3 fee)');
  ok(/sent, waiting for network confirmations \(\d+ of 12\)/.test(String(require('../lib/v9html').walletPage(db, U('Alpha')))), 'the player sees the transaction and its confirmations');
  w.ethereum.mine(12);
  await run();
  eq([W(w1.id).status, W(w1.id).autoPayout.state], ['completed', 'paid'], 'paid after 12 confirmations on the website\'s own nodes');
  ok(W(w1.id).autoPayout.networkFeeCents > 0 && journal.balance(db, 'expense:provider_fees') === W(w1.id).autoPayout.networkFeeCents, 'the network fee is TokenBlox\'s cost, booked from the receipt (' + W(w1.id).autoPayout.networkFeeCents + '¢)');
  eq(journal.balance(db, 'payout:in_flight'), inFlightBefore, 'payout:in_flight is back to where it was');
  eq(W(w1.id).autoPayout.signerState, 'paid', 'the signer agrees on its own node');
  ok(/paid/.test(String(require('../lib/v9html').walletPage(db, U('Alpha')))) && (db.notifications || []).some((n) => n.userId === U('Alpha').id && /on its way/.test(n.title)), 'the player was told it is on its way, then paid');
  // More payouts the same day, and amounts above the old prototype limits: only TokenBlox's own
  // withdrawal limits apply (here raised for the test, as the owner can).
  const w2 = ask('Alpha', 2000).withdrawal; await run(); w.ethereum.mine(12); await run();
  const w3 = ask('Alpha', 9000).withdrawal;
  eq(w3.status, 'approved', '$90 approved by the existing checks');
  await run(); w.ethereum.mine(12); await run();
  eq([W(w2.id).status, W(w3.id).status, usdtOf(alpha)], ['completed', 'completed', 17000000n * 2n + 83500000n], 'a second payout the same day and a $90 payout: both sent automatically ($83.50 for the $90)');

  console.log('C. The existing review decides');
  const bravo = ethAddr(); setUsdt('Bravo', bravo);
  const big = Math.floor(require('../lib/financeAdmin').settings(db).withdrawMaxCents / 2) + 100;
  const w6 = ask('Bravo', big).withdrawal;
  eq(w6.status, 'pending_review', usd(big) + ': the existing review applies (above half the maximum)');
  await run();
  ok(!W(w6.id).autoPayout && W(w6.id).status === 'pending_review', 'in review: nothing is sent');
  cash.review(db, OWNER, w6.id, 'approve', 'Checked it');
  await run();
  eq(W(w6.id).status, 'processing', 'approved in Withdrawals: sent on the next run, no second approval');
  w.ethereum.mine(12); await run();
  eq(W(w6.id).status, 'completed', 'and paid');

  console.log('D. Holds, countries, sanctions, changed addresses');
  const charlie = ethAddr(); setUsdt('Charlie', charlie);
  const w7 = ask('Charlie', 2000).withdrawal;
  require('../lib/payments').hold(db, U('Charlie').id, 'test hold', null, 'review', 'a payment on your account needs a check');
  await run();
  ok(W(w7.id).autoPayout.state === 'blocked' && /payment hold/.test(W(w7.id).autoPayout.why), 'a payment hold after approval: blocked, never sent');
  ok((db.notifications || []).some((n) => n.userId === OWNER.id && /not sent automatically/.test(n.title)), 'the owner is told');
  const delta = sanctionedEth; setUsdt('Delta', delta);
  const w8 = ask('Delta', 2000).withdrawal; await run();
  ok(W(w8.id).autoPayout.state === 'blocked' && /sanctions list/.test(W(w8.id).autoPayout.why), 'a sanctioned address: blocked');
  const echo = ethAddr(); setUsdt('Echo', echo);
  const w9 = ask('Echo', 2000).withdrawal;
  db.settings.countries.byCountry.US = { withdrawal: false };
  await run();
  ok(W(w9.id).autoPayout.state === 'blocked' && /country/.test(W(w9.id).autoPayout.why), 'the country closed withdrawals after the request: blocked');
  cash.review(db, OWNER, w9.id, 'reject', 'Withdrawals closed in the country');
  db.settings.countries.byCountry.US = { withdrawal: true };
  const golf = ethAddr(); setUsdt('Golf', golf);
  const w10 = ask('Golf', 2000).withdrawal;
  const gd = U('Golf').payoutDestinations.find((d) => !d.removedAt); gd.removedAt = new Date().toISOString();
  await run();
  ok(W(w10.id).autoPayout.state === 'blocked' && /address changed/.test(W(w10.id).autoPayout.why), 'the payout address was removed after the request: blocked');
  // A shared address is not a rule of its own: another account's address is paid like any other.
  setUsdt('Golf', alpha);
  const w11 = ask('Golf', 2000).withdrawal; await run(); w.ethereum.mine(12); await run();
  eq(W(w11.id).status, 'completed', 'an address another account also uses: sent (no extra rule)');
  for (const x of [w8, w10]) cash.review(db, OWNER, x.id, 'reject', 'Test cleanup');
  // A stale sanctions list: payouts wait (fail closed), then go out once it is fresh again.
  clock += 49 * HOUR;
  const noList = async (url, o) => { if (/sanctions\.csv/.test(String(url))) throw new Error('down (simulated)'); return fetch(url, o); };
  const w12 = ask('Golf', 2000).withdrawal;
  await run({ fetchImpl: noList });
  ok(W(w12.id).autoPayout?.state === 'waiting' && /sanctions list is out of date/.test(W(w12.id).autoPayout.why) && W(w12.id).status === 'approved', 'a sanctions list older than 48 hours: the payout waits');
  await run(); w.ethereum.mine(12); await run();
  eq(W(w12.id).status, 'completed', 'list downloaded again: sent and paid');
  // The hold is lifted: the blocked withdrawal is looked at again and sent.
  for (const h of db.finance.holds.filter((x) => x.userId === U('Charlie').id)) { h.releasedAt = new Date().toISOString(); h.liftedAt = h.releasedAt; }
  ok(!require('../lib/payments').onHold(db, U('Charlie').id), 'the payment hold is lifted');
  await run(); w.ethereum.mine(12); await run();
  eq([W(w7.id).status, usdtOf(charlie)], ['completed', 17000000n], 'the blocked withdrawal is sent once the existing rule allows it');

  console.log('E. Never twice');
  const hotel = ethAddr(); setUsdt('Hotel', hotel);
  // The signer goes down between its health check and the payout request: the request stays
  // "signing", nothing else happens. (With the signer down from the start nothing is picked at all.)
  const refuse = async (url, o) => { if (/\/v1\/payouts$/.test(String(url))) throw new Error('connect ECONNREFUSED (simulated)'); return fetch(url, o); };
  const e1 = ask('Hotel', 2000).withdrawal;
  await run({ fetchImpl: refuse });
  eq([W(e1.id).status, W(e1.id).autoPayout.state], ['approved', 'signing'], 'signer unreachable: still "signing", money not moved');
  ok(cash.cancelWithdrawal(db, U('Hotel'), e1.id).error && cash.review(db, OWNER, e1.id, 'reject', 'try').error, 'while signing, neither the player nor staff can cancel it (it may already be signed)');
  // The answer is lost after the signer signed (as if the website crashed): the retry gets the same transaction.
  const lose = async (url, o) => { const r = await fetch(url, o); if (/\/v1\/payouts$/.test(String(url))) throw new Error('connection reset (simulated)'); return r; };
  await run({ fetchImpl: lose });
  eq(W(e1.id).autoPayout.state, 'signing', 'answer lost: still "signing"');
  // Two job runs at once: only one does the work.
  const [ra, rb] = await Promise.all([run(), run()]);
  ok(ra.skipped || rb.skipped, 'two runs at the same moment: the second one skips');
  eq([W(e1.id).status, W(e1.id).autoPayout.attempts.length], ['processing', 1], 'the retry got the one transaction signed before');
  w.ethereum.mine(12); await run();
  eq([W(e1.id).status, usdtOf(hotel)], ['completed', 17000000n], 'paid exactly once ($17.00 for a $20 withdrawal)');
  // A broadcast that fails: signed, processing, retried next time.
  w.ethereum.downPaths = new Set(['/eth', '/eth2']);
  const e2 = ask('Hotel', 2000).withdrawal;
  await run();
  ok(W(e2.id).status === 'processing' && !W(e2.id).autoPayout.everBroadcast && W(e2.id).autoPayout.broadcastError, 'the nodes are down: signed and held in payout:in_flight, not broadcast, nothing told to the player');
  w.ethereum.downPaths = new Set();
  await run(); w.ethereum.mine(12); await run();
  eq([W(e2.id).status, usdtOf(hotel)], ['completed', 34000000n], 'broadcast on the next run, paid once');
  // A fee bump: the miner is paused, 21 minutes pass, the bump replaces the payout.
  w.ethereum.automine = false;
  const e3 = ask('Hotel', 2000).withdrawal;
  await run();
  const firstTx = W(e3.id).autoPayout.attempts[0].txid;
  clock += 21 * MIN; await run();
  eq(W(e3.id).autoPayout.attempts.map((a) => a.kind), ['payout', 'bump'], 'after 20 minutes unconfirmed: a fee bump with the same nonce');
  w.ethereum.mine(13); await run();
  eq([W(e3.id).status, W(e3.id).payoutRef !== firstTx, usdtOf(hotel)], ['completed', true, 51000000n], 'the bump was mined, the payout counted once');
  w.ethereum.automine = true;
  // The payout wallet runs low: the signer refuses before signing, the withdrawal waits.
  const kept = w.ethereum.token.get(HOT.eth.toLowerCase());
  w.ethereum.token.set(HOT.eth.toLowerCase(), 1000000n);
  const e4 = ask('Hotel', 2000).withdrawal;
  await run();
  ok(W(e4.id).status === 'approved' && W(e4.id).autoPayout.state === 'waiting' && /funded/.test(W(e4.id).autoPayout.why), 'the payout wallet ran low: the signer refuses before signing, the withdrawal waits');
  ok((db.notifications || []).some((n) => n.userId === OWNER.id && /waiting/.test(n.title)), 'and the owner is told');
  w.ethereum.token.set(HOT.eth.toLowerCase(), kept);
  await run();
  ok(W(e4.id).autoPayout.state === 'sent', 'topped up: signed on the next run');
  w.ethereum.mine(12); await run();
  // A conflict (the record changed after signing): the job stops itself.
  W(e4.id).status = 'approved'; Object.assign(W(e4.id).autoPayout, { state: 'signing', payoutCents: 1600 });
  await run();
  ok(ap.settings(db).tripped && /conflict/.test(ap.settings(db).tripped.reason), 'a request for the same withdrawal with other details: the signer refuses and automatic payouts stop themselves');
  W(e4.id).status = 'completed';
  Object.assign(W(e4.id).autoPayout, { state: 'paid', payoutCents: 1700 });

  console.log('F. STOP and ON');
  await run();
  ok((await H.call(signer.base, w.secret, 'GET', '/v1/health')).json.stopped, 'the trip also stopped the signer');
  ok(ap.stop(db, OWNER, 'manual stop for the test').ok && !ap.settings(db).enabled, 'STOP works without a code');
  eq(ap.stop(db, U('Bravo'), 'x').error, 'Only the owner or a withdrawal reviewer can stop automatic payouts.', 'a player cannot stop it');
  const h1 = ask('Hotel', 2000).withdrawal;
  await run();
  ok(!W(h1.id).autoPayout && W(h1.id).status === 'approved', 'while stopped nothing is picked');
  ok(ap.switchOn(db, OWNER, 'Back on after the test stop', clock).ok, 'the owner turns it on (fresh website code in the route, no signer code)');
  await run();
  ok(!(await H.call(signer.base, w.secret, 'GET', '/v1/health')).json.stopped, 'the signer the website had stopped was started again');
  await run();
  eq(W(h1.id).autoPayout?.state, 'sent', 'and on the next run the waiting withdrawal went out');
  w.ethereum.mine(12); await run();
  eq(W(h1.id).status, 'completed', 'paid');
  // The signer stopped itself (an anomaly): the website cannot start it again; the owner acknowledges
  // it on the signer's own service (SIGNER_ACK_ANOMALY), then turns automatic payouts on.
  await signer.stop();
  const stateFile = path.join(w.dir, 'state.json'), sj = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  sj.stopped = { at: new Date().toISOString(), reason: 'anomaly: test', by: 'signer', anomalyId: 'an_test0001' };
  fs.writeFileSync(stateFile, JSON.stringify(sj));
  signer = await H.spawnSigner(w.env); process.env.SIGNER_URL = signer.base;
  const h2 = ask('Hotel', 2000).withdrawal;
  await run();
  ok(/SIGNER_ACK_ANOMALY=an_test0001/.test(ap.settings(db).tripped?.reason || '') && !W(h2.id).autoPayout, 'an anomaly stop: the website\'s start is refused, automatic payouts stop themselves, nothing is sent');
  ok(ap.switchOn(db, OWNER, 'Trying again before the acknowledgement', clock).ok, 'the owner turns it on before acknowledging it on the signer');
  await run();
  ok(ap.settings(db).tripped && !W(h2.id).autoPayout, 'still refused: it stops again');
  await signer.stop();
  signer = await H.spawnSigner({ ...w.env, SIGNER_ACK_ANOMALY: 'an_test0001' }); process.env.SIGNER_URL = signer.base;
  ok(ap.switchOn(db, OWNER, 'Anomaly checked and acknowledged on the signer', clock).ok, 'acknowledged on the signer; the owner turns it on');
  await run(); await run();
  eq(W(h2.id).autoPayout?.state, 'sent', 'the signer started and the waiting withdrawal went out');
  w.ethereum.mine(12); await run();
  eq(W(h2.id).status, 'completed', 'paid');

  console.log('G. Cancellation and a failed transfer');
  w.ethereum.automine = false;
  const f1 = ask('Hotel', 2000).withdrawal;
  await run();
  eq(ap.cancel(db, U('Bravo'), f1.id, 'Not mine to cancel', clock).error, 'Only the owner cancels automatic payouts.', 'only the owner cancels');
  ok(ap.cancel(db, OWNER, f1.id, 'Cancelling for the test', clock).ok, 'the owner asks to cancel');
  await run();
  eq(W(f1.id).autoPayout.attempts.map((a) => a.kind), ['payout', 'cancel'], 'a cancellation with the same nonce was signed and broadcast');
  w.ethereum.mine(13); await run();
  eq([W(f1.id).autoPayout.state, W(f1.id).autoPayout.signerState], ['voided', 'voided'], 'the cancellation is confirmed: nothing was paid');
  eq(usdtOf(hotel), 102000000n, 'the player received nothing for it (still $102.00 from six payouts)');
  const before = avail('Hotel');
  ok(ap.returnToPlayer(db, OWNER, f1.id, 'Cancelled on chain, nothing paid').ok, 'the owner returns the money');
  eq([W(f1.id).status, avail('Hotel') - before], ['failed', 2000], 'the $20 is back in the player\'s Real Money');
  const f2 = ask('Hotel', 2000).withdrawal;
  await run();
  w.ethereum.freeze(hotel);
  w.ethereum.mine(13); await run();
  eq(W(f2.id).autoPayout.state, 'reverted', 'a transfer that failed on the chain: recorded as reverted');
  ok(ap.returnToPlayer(db, OWNER, f2.id, 'Failed on chain, nothing paid').ok && W(f2.id).status === 'failed', 'the owner returns it');
  w.ethereum.freeze(hotel, false); w.ethereum.automine = true;

  console.log('H. Bitcoin');
  const fox = btcAddr();
  ok(cash.setPayoutDestination(db, U('Foxtrot'), { provider: 'manual_btc', label: 'BTC', account: fox }).ok, 'a regtest Bitcoin address is accepted in test mode');
  await btcCheck.refreshPrice({ nowMs: Date.now() });
  const q = btcPayout.issueQuote(U('Foxtrot'));
  const g1 = cash.requestWithdrawal(db, U('Foxtrot'), 2000, { requestKey: 'k_btc1', btcQuote: btcPayout.readQuote(U('Foxtrot'), q.token) }).withdrawal;
  eq(g1.btc.sats, 28333, '$17 at $60,000 = 28,333 sats, locked at the request');
  await run();
  eq(W(g1.id).status, 'processing', 'approved: signed and broadcast to both Bitcoin APIs');
  w.bitcoin.mine(3); await run();
  const paidBtc = W(g1.id);
  eq([paidBtc.status, paidBtc.autoPayout.state], ['completed', 'paid'], 'paid after 3 confirmations on both APIs');
  const tx = w.bitcoin.txs.get(paidBtc.payoutRef);
  ok(tx.vout.filter((o) => require(path.join(SIGNER_DIR, 'test', 'helpers', 'testchain')).scriptAddress(o.script, 'bcrt').address === fox).reduce((s, o) => s + o.value, 0) === 28333, 'exactly the locked 28,333 sats reached the player');
  ok(paidBtc.autoPayout.networkFeeCents > 0, 'the Bitcoin network fee is booked from the transaction (' + paidBtc.autoPayout.networkFeeCents + '¢)');

  console.log('I. What the owner and the player see');
  const fin = String(require('../lib/financehtml').financePage(db, OWNER, { mfaAt: new Date().toISOString() }));
  ok(/id="auto-payouts"/.test(fin) && /STOP automatic payouts/.test(fin) && /Local test chains · sandbox money only/.test(fin), 'Admin → Finance shows the panel, the STOP button and the network');
  ok(!/signerCode|Signer approval code|Limits \(testing phase\)|Approve and send/.test(fin), 'no signer code fields, limits or extra approval on the page');
  ok(!fin.includes(w.secret), 'no signer secret on the page');
  const keys = JSON.parse(fs.readFileSync(path.join(w.dir, 'test-keys.json'), 'utf8'));
  const everything = JSON.stringify(db) + fin;
  ok(![keys.eth, keys.btc].some((k) => everything.includes(k)), 'the payout keys appear nowhere in the website\'s data or pages');
  const wal = String(require('../lib/v9html').walletPage(db, U('Foxtrot')));
  ok(/approved withdrawals are sent automatically/.test(wal), 'the Wallet says approved withdrawals are sent automatically');
  ok(!/Signer:|sanction|risk signal|anomal/i.test(wal), 'and nothing internal');
  eq(journal.verify(db), [], 'the books balance');
  ok(db.auditLog.some((a) => a.action === 'auto_payout_signing_requested') && db.auditLog.some((a) => a.action === 'auto_payout_paid') && db.auditLog.some((a) => a.action === 'auto_payout_stopped') && db.auditLog.some((a) => a.action === 'auto_payout_returned'), 'every step is in the audit log');

  await signer.stop(); w.net.server.close();
  console.log('TokenBlox automatic payout checks passed (' + checks + ' checks)');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
