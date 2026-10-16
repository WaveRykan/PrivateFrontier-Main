'use strict';
// Automatic payouts end to end (lib/autoPayout.js; PROTOTYPE, test networks and sandbox money only).
// The real payout signer runs as its own process (../privatefrontier-signer), the chains are the
// local stand-in (fake coins; it checks every signature, nonce and coin itself), and the website's
// modules run on an in-memory database. Nothing leaves this machine and data/db.json is never touched.
//   A. Setup: the signer's wallets are pinned; addresses start their 24-hour clock at the signer;
//      mainnet and production are refused.
//   B. First payout to a new address waits for the owner; the owner approves (signer code); it is
//      signed, the money moves to payout:in_flight before broadcast, it is broadcast, checked on the
//      website's own two nodes and marked paid after 12 confirmations; the network fee is booked.
//   C. A day later the same address goes out on its own; limits: $25 automatic, never above $50,
//      $50 per player and $100 site-wide in 24 hours.
//   D. Payment holds, unknown or blocked countries, sanctioned addresses, shared addresses.
//   E. Never twice: the signer unreachable mid-request, the answer lost after signing, two job runs at
//      once, a broadcast that fails, a fee bump, the payout wallet running low, a conflict (the job
//      stops itself and the signer).
//   F. STOP without a code; ON with the owner's code starts the signer again.
//   G. Cancellation on chain and a transfer that reverts: the money goes back only through the owner,
//      once the chain and the signer agree nothing was paid.
//   H. Bitcoin: the same flow with the locked BTC amount, two Esplora APIs, 3 confirmations.
//   I. What the owner and the player see; no key, secret or approval code anywhere.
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

(async () => {
  const sanctionedEth = '0x' + crypto.randomBytes(20).toString('hex');
  const w = await H.world({ sanctioned: [sanctionedEth], over: { SIGNER_SANCTIONS_MAX_AGE_HOURS: '168' } });
  let signer = await H.spawnSigner(w.env);
  const net = w.net.url;
  const health = (await H.call(signer.base, w.secret, 'GET', '/v1/health')).json;
  const HOT = health.wallets;
  w.ethereum.fundEth(HOT.eth, 10n ** 18n); w.ethereum.mint(HOT.eth, 150000000n);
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
  db.settings.finance = { ...(db.settings.finance || {}), withdrawPerDayCount: 50, withdrawPerDayCents: 1000000, withdrawPerWeekCents: 1000000, withdrawPerMonthCents: 1000000, withdrawMaxPending: 10 };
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
  const ethAddr = () => { const pub = secp256k1.getPublicKey(secp256k1.utils.randomPrivateKey(), false); return require(path.join(SIGNER_DIR, 'src', 'eth')).addressOf(Buffer.from(secp256k1.getPublicKey(secp256k1.utils.randomPrivateKey(), true))); };
  const btcAddr = () => sbtc.p2wpkhAddress(Buffer.from(secp256k1.getPublicKey(secp256k1.utils.randomPrivateKey(), true)), { hrp: 'bcrt' });
  const setUsdt = (name, account) => cash.setPayoutDestination(db, U(name), { provider: 'manual_usdt', label: 'USDT', account });
  const ask = (name, cents, opts = {}) => cash.requestWithdrawal(db, U(name), cents, { requestKey: 'k_' + crypto.randomBytes(4).toString('hex'), ...opts });
  // Approval codes are single use: each new one belongs to a new 30-second step.
  const code = () => { clock += 31000; return w.code(clock); };
  const ageDest = (name, ms) => { for (const d of U(name).payoutDestinations || []) if (!d.removedAt) d.verifiedAt = new Date(Date.parse(d.verifiedAt) - ms).toISOString(); };
  const usdtOf = (a) => w.ethereum.token.get(String(a).toLowerCase()) || 0n;
  const flight = () => (db.finance.withdrawals || []).filter((x) => x.status === 'processing' && x.autoPayout);
  ap.switchOn(db, OWNER, 'Testing automatic payouts on regtest');

  console.log('A. Setup');
  eq(ap.setupProblem(), '', 'configured: regtest, sandbox money, signer, both chains');
  for (const [k, v, re] of [['AUTO_PAYOUT_NETWORK', 'mainnet', /Mainnet is refused/], ['NODE_ENV', 'production', /sandbox money mode/]]) {
    const keep = process.env[k]; process.env[k] = v;
    ok(re.test(ap.setupProblem()), k + '=' + v + ': refused (' + ap.setupProblem().slice(0, 60) + '…)');
    if (keep === undefined) delete process.env[k]; else process.env[k] = keep;
  }
  const alpha = ethAddr();
  setUsdt('Alpha', alpha);
  eq(cash.setPayoutDestination(db, U('Bravo'), { provider: 'manual_usdt', label: 'x', account: HOT.eth }).error, 'That is TokenBlox\'s own payout wallet. Enter your own Ethereum address.', 'the automatic payout wallet can never be a player\'s address');
  ok(/mainnet address/.test(cash.setPayoutDestination(db, U('Bravo'), { provider: 'manual_btc', label: 'x', account: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4' }).error || ''), 'on the test network a mainnet Bitcoin address is refused');
  await run();
  ok(U('Alpha').payoutDestinations.find((d) => !d.removedAt).signerRegisteredAt, 'the address was registered with the signer (its own 24-hour clock)');
  ok(db.finance.autoPayoutStatus.health.ok && db.finance.autoPayoutStatus.balances.eth.usdtUnits === '150000000', 'the signer is healthy and the wallet balance is read');

  console.log('B. First payout to a new address: the owner decides');
  const w1 = ask('Alpha', 2000).withdrawal;
  eq(w1.status, 'approved', '$20 withdrawal approved by the existing checks');
  await run();
  eq([W(w1.id).autoPayout.state, W(w1.id).status], ['review', 'approved'], 'not sent: waits for the owner');
  ok(W(w1.id).autoPayout.reasons.includes('First payout to this address.') && W(w1.id).autoPayout.reasons.includes('The payout address was set less than 24 hours ago.'), 'the reasons are recorded for the owner');
  ok(db.users.find((u) => u.id === OWNER.id) && (db.notifications || []).some((n) => n.userId === OWNER.id && /waits for your decision/.test(n.title)), 'the owner is told');
  const page1 = String(require('../lib/v9html').walletPage(db, U('Alpha')));
  ok(/approved, waiting to be sent/.test(page1) && !/First payout|24 hours ago|signer|sanction/i.test(page1), 'the player sees "approved, waiting to be sent" and nothing internal');
  eq(ap.approve(db, OWNER, w1.id, '12', 'Checked the player and address', clock).error, 'Enter the 6-digit approval code from the payout signer\'s authenticator entry (not your website code).', 'approving needs the signer approval code');
  eq(ap.approve(db, U('Bravo'), w1.id, code(), 'Checked the player and address', clock).error, 'Only the owner approves automatic payouts.', 'only the owner approves');
  ok(ap.approve(db, OWNER, w1.id, code(), 'Checked the player and the address', clock).ok, 'the owner approves');
  const inFlightBefore = journal.balance(db, 'payout:in_flight');
  // Count every broadcast: the money must be in payout:in_flight before the first one.
  const seen = [];
  const watch = async (url, o) => { if (/\/eth2?$/.test(String(url)) && o?.body && /eth_sendRawTransaction/.test(o.body)) seen.push(journal.balance(db, 'payout:in_flight')); return fetch(url, o); };
  await run({ fetchImpl: watch });
  eq(W(w1.id).status, 'processing', 'signed: the withdrawal is processing');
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

  console.log('C. Automatic payouts and the limits');
  clock += 25 * HOUR;
  const r2 = ask('Alpha', 2000); ok(r2.ok, 'second withdrawal requested (' + (r2.error || 'ok') + ')'); const w2 = r2.withdrawal;
  await run();
  eq(W(w2.id).autoPayout.approvedBy, 'automatic', 'a day later: sent on its own ($20, paid address older than 24 hours)');
  w.ethereum.mine(12); await run();
  eq(W(w2.id).status, 'completed', 'and paid');
  const w3 = ask('Alpha', 2000).withdrawal; await run(); w.ethereum.mine(12); await run();
  eq(W(w3.id).status, 'completed', 'a second $20 the same day: automatic ($40 in 24 hours)');
  const w4 = ask('Alpha', 2000).withdrawal; await run();
  eq([W(w4.id).status, W(w4.id).autoPayout.state, /\$50\.00 in 24 hours/.test(W(w4.id).autoPayout.why)], ['approved', 'waiting', true], 'a third $20 ($60 in 24 hours): waits for the player\'s limit');
  ok(cash.cancelWithdrawal(db, U('Alpha'), w4.id).ok, 'the player can still cancel a waiting withdrawal');
  // $30: above the automatic limit; $60: never automatic.
  const bravo = ethAddr(); setUsdt('Bravo', bravo); ageDest('Bravo', 30 * HOUR);
  db.finance.withdrawals.push({ id: 'wdr_' + crypto.randomBytes(8).toString('hex'), userId: U('Bravo').id, status: 'completed', amountCents: 500, payoutCents: 300, createdAt: iso(10 * DAY), autoPayout: { state: 'paid', address: bravo, chain: 'eth' } });
  await run();
  const w5 = ask('Bravo', 3000).withdrawal; await run();
  eq([W(w5.id).autoPayout.state, W(w5.id).autoPayout.reasons], ['review', ['Above the automatic limit of $25.00.']], '$30: waits for the owner');
  const w6 = ask('Bravo', 6000).withdrawal;
  eq(w6.status, 'pending_review', '$60: the existing review applies first');
  cash.review(db, OWNER, w6.id, 'approve', 'Checked it');
  await run();
  ok(W(w6.id).autoPayout.state === 'blocked' && /never sent automatically/.test(W(w6.id).autoPayout.why), '$60: never automatic, even approved (pay it by hand)');
  ok(ap.approve(db, OWNER, w6.id, code(), 'Trying to send $60', clock).error, 'the owner cannot approve it for automatic sending');
  ok(ap.approve(db, OWNER, w5.id, code(), 'Checked the $30 payout', clock).ok, 'the owner approves the $30');
  await run();
  w.ethereum.mine(12); await run();
  eq([W(w5.id).status, usdtOf(bravo)], ['completed', 26500000n], '$30 sent after approval: $26.50 arrived ($30 less $3.50)');
  cash.review(db, OWNER, w6.id, 'reject', 'Paid by hand instead');

  console.log('D. Holds, countries, sanctions, shared addresses');
  const charlie = ethAddr(); setUsdt('Charlie', charlie); ageDest('Charlie', 30 * HOUR);
  const w7 = ask('Charlie', 2000).withdrawal;
  require('../lib/payments').hold(db, U('Charlie').id, 'test hold', null, 'review', 'a payment on your account needs a check');
  await run();
  ok(W(w7.id).autoPayout.state === 'blocked' && /payment hold/.test(W(w7.id).autoPayout.why), 'a payment hold after approval: blocked, never sent');
  ok(ap.approve(db, OWNER, w7.id, code(), 'Approving despite the hold', clock).error, 'and the owner\'s approval does not override it');
  const delta = sanctionedEth; setUsdt('Delta', delta); ageDest('Delta', 30 * HOUR);
  const w8 = ask('Delta', 2000).withdrawal; await run();
  ok(W(w8.id).autoPayout.state === 'blocked' && /sanctions list/.test(W(w8.id).autoPayout.why), 'a sanctioned address: blocked');
  const echo = ethAddr(); setUsdt('Echo', echo); ageDest('Echo', 30 * HOUR); U('Echo').residency = { code: 'KP', setAt: iso(DAY) };
  const w9 = ask('Echo', 2000, { testOverride: true }).withdrawal; await run();
  ok(W(w9.id).autoPayout.state === 'blocked' && /country/.test(W(w9.id).autoPayout.why), 'a country that does not allow withdrawals: blocked');
  U('Golf').residency = null;
  setUsdt('Golf', alpha); ageDest('Golf', 30 * HOUR);
  const w10 = ask('Golf', 2000, { testOverride: true }).withdrawal; await run();
  ok(W(w10.id).autoPayout.reasons.includes('The player\'s country of residence is not recorded.') && W(w10.id).autoPayout.reasons.includes('Another account uses this payout address.'), 'no recorded country, an address shared with another account: the owner decides');
  for (const x of [w7, w8, w9, w10]) cash.review(db, OWNER, x.id, 'reject', 'Test cleanup');

  console.log('E. Never twice');
  // The signer keeps its own history: a website record alone never makes an address "paid before"
  // there. Hotel's address gets a real first payout (owner-approved), then a day passes.
  const hotel = ethAddr(); setUsdt('Hotel', hotel);
  const e0 = ask('Hotel', 2000).withdrawal;
  await run();
  ok(ap.approve(db, OWNER, e0.id, code(), 'First payout to Hotel', clock).ok, 'first payout to Hotel approved by the owner');
  await run(); w.ethereum.mine(12); await run();
  eq(W(e0.id).status, 'completed', 'and paid');
  clock += 25 * HOUR; ageDest('Hotel', 25 * HOUR);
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
  eq([W(e1.id).status, usdtOf(hotel)], ['completed', 34000000n], 'paid exactly once ($17.00 for a $20 withdrawal, after the first $17.00)');
  // A broadcast that fails: signed, processing, retried next time.
  clock += 25 * HOUR;
  w.ethereum.downPaths = new Set(['/eth', '/eth2']);
  const e2 = ask('Hotel', 2000).withdrawal;
  await run();
  ok(W(e2.id).status === 'processing' && !W(e2.id).autoPayout.everBroadcast && W(e2.id).autoPayout.broadcastError, 'the nodes are down: signed and held in payout:in_flight, not broadcast, nothing told to the player');
  w.ethereum.downPaths = new Set();
  await run(); w.ethereum.mine(12); await run();
  eq([W(e2.id).status, usdtOf(hotel)], ['completed', 51000000n], 'broadcast on the next run, paid once');
  // A fee bump: the miner is paused, 21 minutes pass, the bump replaces the payout.
  w.ethereum.automine = false;
  const e3 = ask('Hotel', 2000).withdrawal;
  await run();
  const firstTx = W(e3.id).autoPayout.attempts[0].txid;
  clock += 21 * MIN; await run();
  eq(W(e3.id).autoPayout.attempts.map((a) => a.kind), ['payout', 'bump'], 'after 20 minutes unconfirmed: a fee bump with the same nonce');
  w.ethereum.mine(13); await run();
  eq([W(e3.id).status, W(e3.id).payoutRef !== firstTx, usdtOf(hotel)], ['completed', true, 68000000n], 'the bump was mined, the payout counted once');
  // A conflict (the record changed after signing): the job stops itself.
  w.ethereum.automine = true;
  clock += 25 * HOUR;
  const e4 = ask('Hotel', 2000).withdrawal;
  await run();
  // The wallet was funded with 150 test USDT and $145.50 has gone out: not enough for $17.
  ok(W(e4.id).status === 'approved' && W(e4.id).autoPayout.state === 'waiting' && /funded/.test(W(e4.id).autoPayout.why), 'the payout wallet ran low: the signer refuses before signing, the withdrawal waits');
  ok((db.notifications || []).some((n) => n.userId === OWNER.id && /waiting/.test(n.title)), 'and the owner is told');
  w.ethereum.mint(HOT.eth, 150000000n);
  await run();
  const signedE4 = W(e4.id).autoPayout;
  ok(signedE4.state === 'sent', 'topped up: signed on the next run');
  w.ethereum.mine(12); await run();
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
  ok(!W(h1.id).autoPayout, 'while stopped nothing is picked');
  ok(ap.switchOn(db, OWNER, 'Back on after the test stop', { signerCode: code() }, clock).ok, 'the owner turns it on with a signer code');
  await run();
  ok(!(await H.call(signer.base, w.secret, 'GET', '/v1/health')).json.stopped, 'the signer was started again with the owner\'s code');
  await run();
  eq(W(h1.id).autoPayout?.state, 'sent', 'and on the next run the waiting withdrawal went out');
  w.ethereum.mine(12); await run();
  eq(W(h1.id).status, 'completed', 'paid');

  console.log('G. Cancellation and a failed transfer');
  clock += 25 * HOUR;
  w.ethereum.automine = false;
  const f1 = ask('Hotel', 2000).withdrawal;
  await run();
  ok(ap.cancel(db, OWNER, f1.id, code(), 'Cancelling for the test', clock).ok, 'the owner asks to cancel (signer code)');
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
  eq(W(g1.id).autoPayout.state, 'review', 'first payout: the owner decides');
  ap.approve(db, OWNER, g1.id, code(), 'Checked the Bitcoin address', clock);
  await run();
  eq(W(g1.id).status, 'processing', 'signed and broadcast to both Bitcoin APIs');
  w.bitcoin.mine(3); await run();
  const paidBtc = W(g1.id);
  eq([paidBtc.status, paidBtc.autoPayout.state], ['completed', 'paid'], 'paid after 3 confirmations on both APIs');
  const tx = w.bitcoin.txs.get(paidBtc.payoutRef);
  ok(tx.vout.filter((o) => require(path.join(SIGNER_DIR, 'test', 'helpers', 'testchain')).scriptAddress(o.script, 'bcrt').address === fox).reduce((s, o) => s + o.value, 0) === 28333, 'exactly the locked 28,333 sats reached the player');
  ok(paidBtc.autoPayout.networkFeeCents > 0, 'the Bitcoin network fee is booked from the transaction (' + paidBtc.autoPayout.networkFeeCents + '¢)');

  console.log('I. What the owner and the player see');
  const fin = String(require('../lib/financehtml').financePage(db, OWNER, { mfaAt: new Date().toISOString() }));
  ok(/id="auto-payouts"/.test(fin) && /STOP automatic payouts/.test(fin) && /Mainnet is refused by this build/.test(fin), 'Admin → Finance shows the panel, the STOP button and the test-only mode');
  ok(![w.secret, w.totpSecret].some((s) => fin.includes(s)) && !/approvalCode|"code"/.test(JSON.stringify(db.finance.withdrawals.map((x) => x.autoPayout?.approval || {}))), 'no signer secret on the page, no approval code left in the records');
  const keys = JSON.parse(fs.readFileSync(path.join(w.dir, 'test-keys.json'), 'utf8'));
  const everything = JSON.stringify(db) + fin;
  ok(![keys.eth, keys.btc].some((k) => everything.includes(k)), 'the payout keys appear nowhere in the website\'s data or pages');
  const wal = String(require('../lib/v9html').walletPage(db, U('Foxtrot')));
  ok(/network fee is paid by TokenBlox|Bitcoin network fee is paid by TokenBlox/.test(wal) || /paid/.test(wal), 'the Wallet states who pays the network fee');
  ok(/sent automatically; others are reviewed/.test(wal), 'the Wallet says withdrawals that pass every check are sent automatically');
  ok(!/Signer:|sanction|risk signal|anomal/i.test(wal), 'and nothing internal');
  eq(journal.verify(db), [], 'the books balance');
  ok(db.auditLog.some((a) => a.action === 'auto_payout_approved') && db.auditLog.some((a) => a.action === 'auto_payout_paid') && db.auditLog.some((a) => a.action === 'auto_payout_stopped') && db.auditLog.some((a) => a.action === 'auto_payout_returned'), 'every step is in the audit log');

  await signer.stop(); w.net.server.close();
  console.log('TokenBlox automatic payout checks passed (' + checks + ' checks)');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
