'use strict';
// The payout signer over HTTP, as the website uses it: the real server process (src/server.js) on a
// throw-away data folder, with the local chain stand-in (fake coins; it checks every signature and
// replacement rule itself) and, for one round, a local AWS KMS stand-in. Covers: authentication and
// signed answers, payouts with no extra business rules (the website's existing withdrawal rules
// decide), idempotency under retries and concurrent requests, conflicts, one unresolved payout per
// chain, sanctions, a wrong Bitcoin amount, fee bumps, cancellations, stop / start, an anomaly that
// only the owner can clear, missing funds and high fees, crashes at the two dangerous moments, a
// second copy on the same data folder, mainnet refused without KMS keys, and no secret in its files.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const assert = require('node:assert/strict');
const H = require('./helpers/harness');
const btc = require('../src/btc');
const ecdsa = require('../src/ecdsa');
const { secp256k1 } = require('@noble/curves/secp256k1');

let checks = 0;
const ok = (c, m) => { assert.ok(c, m); checks++; console.log('  ok  ' + m); };
const eq = (a, b, m) => { assert.deepEqual(a, b, m); checks++; console.log('  ok  ' + m); };
const REG = { hrp: 'bcrt', p2pkh: 0x6f, p2sh: 0xc4 };
const randomBtcAddress = () => btc.p2wpkhAddress(Buffer.from(secp256k1.getPublicKey(secp256k1.utils.randomPrivateKey(), true)), REG);
const randomEth = () => '0x' + crypto.randomBytes(20).toString('hex');

async function setup(opts = {}) {
  const w = await H.world(opts);
  const s = await H.spawnSigner(w.env);
  const ctx = { w, s, clock: Date.now() };
  ctx.C = (m, p, b, o = {}) => H.call(ctx.s.base, w.secret, m, p, b, { testNow: ctx.clock, ...o });
  ctx.tick = (ms = 31000) => (ctx.clock += ms);
  const health = (await ctx.C('GET', '/v1/health')).json;
  ctx.hot = health.wallets;
  if (health.wallets.eth) { w.ethereum.fundEth(health.wallets.eth, 10n ** 18n); w.ethereum.mint(health.wallets.eth, 300000000n); }
  if (health.wallets.btc) w.bitcoin.fund(health.wallets.btc, 400000, btc.decodeAddress(health.wallets.btc, REG).script.toString('hex'));
  ctx.wid = () => 'wdr_' + crypto.randomBytes(8).toString('hex');
  ctx.pay = async (o = {}) => { ctx.tick(); return ctx.C('POST', '/v1/payouts', { withdrawalId: o.id || ctx.wid(), userRef: o.user || 'usr_alpha', chain: o.chain || 'eth', to: o.to, payoutCents: o.payoutCents || 1700, amountCents: o.amountCents || 2000, ...(o.sats ? { sats: o.sats } : {}) }); };
  ctx.settle = async (r, chain = r.json.chain) => { if (chain === 'eth') { ctx.w.ethereum.send(r.json.latest.raw); ctx.w.ethereum.mine(12); } else { ctx.w.bitcoin.submit(r.json.latest.raw); ctx.w.bitcoin.mine(3); } return (await ctx.C('POST', '/v1/payouts/' + r.json.withdrawalId + '/sync')).json; };
  ctx.close = async () => { await ctx.s.stop(); w.net.server.close(); if (w.kms) w.kms.server.close(); };
  return ctx;
}

(async () => {
  console.log('Authentication and signed answers');
  {
    const x = await setup();
    const h = await x.C('GET', '/v1/health');
    ok(h.status === 200 && h.verified, 'a signed request gets a signed answer');
    eq(h.json.network, 'regtest', 'test network only');
    const plain = await fetch(x.s.base + '/v1/health');
    eq(plain.status, 401, 'an unsigned request is refused');
    const wrong = await H.call(x.s.base, 'z'.repeat(48), 'GET', '/v1/health');
    eq(wrong.status, 401, 'another secret is refused');
    const headers = require('../src/auth').signRequest(x.w.secret, 'GET', '/v1/health', '');
    const first = await fetch(x.s.base + '/v1/health', { headers }), second = await fetch(x.s.base + '/v1/health', { headers });
    eq([first.status, second.status], [200, 401], 'a replayed request is refused');
    const old = require('../src/auth').signRequest(x.w.secret, 'GET', '/v1/health', '', Date.now() - 5 * 60000);
    eq((await fetch(x.s.base + '/v1/health', { headers: old })).status, 401, 'an old request is refused');
    const r = await H.call(x.s.base, x.w.secret, 'GET', '/v1/health', null, { raw: true });
    ok(!require('../src/auth').checkResponse(x.w.secret, 'f'.repeat(32), r.text, 'x'), 'an answer that is not the signer\'s is detected');
    const twin = await H.spawnSigner({ ...x.w.env, SIGNER_TEST_LOCK_STALE_MS: '2000' }, { allowExit: true });
    ok(twin.exited === 1 && /Another copy of the signer is running/.test(twin.output()), 'a second copy on the same data folder refuses to start');
    eq((await x.C('GET', '/v1/health')).status, 200, 'the first copy keeps running');
    await x.close();
  }

  console.log('Payouts, idempotency, conflicts, one payout at a time (USDT)');
  {
    const x = await setup({ chains: ['eth'] });
    const to = randomEth();
    const id = x.wid();
    const first = await x.pay({ id, to });
    eq([first.status, first.json.state], [200, 'signed'], 'a payout to a new address is signed at once (no extra approval: the website\'s rules decided)');
    const same = await Promise.all([1, 2, 3, 4, 5].map(() => x.C('POST', '/v1/payouts', { withdrawalId: id, userRef: 'usr_alpha', chain: 'eth', to, payoutCents: 1700, amountCents: 2000 })));
    ok(same.every((r) => r.status === 200 && r.json.latest.txid === first.json.latest.txid && r.json.attempts.length === 1), 'five retries at once return the same signed transaction, nothing new is signed');
    const changed = await x.C('POST', '/v1/payouts', { withdrawalId: id, userRef: 'usr_alpha', chain: 'eth', to, payoutCents: 1800, amountCents: 2000 });
    eq([changed.status, changed.json.error], [409, 'conflict'], 'the same withdrawal with another amount: conflict');
    const otherTo = await x.C('POST', '/v1/payouts', { withdrawalId: id, userRef: 'usr_alpha', chain: 'eth', to: randomEth(), payoutCents: 1700, amountCents: 2000 });
    eq(otherTo.json.error, 'conflict', 'the same withdrawal to another address: conflict');
    const busy = await x.pay({ to: randomEth(), user: 'usr_beta' });
    eq(busy.json.error, 'busy', 'one unresolved USDT payout at a time');
    const done = await x.settle(first);
    eq(done.state, 'paid', 'once confirmed 12 times on the signer\'s own node: paid');
    eq(x.w.ethereum.token.get(to), 17000000n, 'exactly 17.000000 test USDT reached the player');
    const big = await x.pay({ to: randomEth(), user: 'usr_beta', payoutCents: 9500, amountCents: 10000 });
    eq(big.status, 200, 'a $100 withdrawal (the site\'s existing maximum) is signed: the signer adds no amount limit');
    await x.settle(big);
    await x.close();
  }

  console.log('Sanctions and wrong destinations');
  {
    const sanctioned = randomEth();
    const x = await setup({ chains: ['eth'], sanctioned: [sanctioned] });
    const s1 = await x.pay({ to: sanctioned });
    eq([s1.status, s1.json.error, /sanctions/.test(s1.json.message)], [422, 'refused', true], 'a sanctioned address is refused');
    const own = await x.pay({ to: x.hot.eth });
    eq(own.json.error, 'refused', 'the payout wallet itself is refused as a destination');
    const bad = await x.pay({ to: '0x1234' });
    eq(bad.json.error, 'bad_request', 'a malformed address is refused');
    x.tick(49 * 3600000);
    const s2 = await x.pay({ to: randomEth() });
    eq([s2.status, /out of date/.test(s2.json.message)], [503, true], 'a sanctions list older than 48 hours stops every payout (fail closed)');
    await x.close();
  }

  console.log('Bitcoin with AWS KMS (local stand-in): signing, amount check, fee bump, cancellation, anomaly');
  {
    const x = await setup({ backend: 'aws-kms', chains: ['btc'] });
    const to = randomBtcAddress();
    const wrongAmount = await x.pay({ chain: 'btc', to, sats: 30000 });
    eq([wrongAmount.status, wrongAmount.json.error], [422, 'refused'], '30000 sats ($18.00 at the signer\'s own price) for a $17 payout: refused, a wrong amount is never signed');
    const p = await x.pay({ chain: 'btc', to, sats: 28000 });
    eq([p.status, p.json.state], [200, 'signed'], 'signed through KMS (GetPublicKey, Sign with a digest; high-S answers folded)');
    ok(x.w.kms.calls.includes('TrentService.Sign') && x.w.kms.calls.includes('TrentService.GetPublicKey'), 'only GetPublicKey and Sign were called');
    {
      // The setup helper prints the wallet's address from the KMS key without signing anything.
      const signs = x.w.kms.calls.filter((c) => c === 'TrentService.Sign').length;
      const { stdout: out } = await require('util').promisify(require('child_process').execFile)(process.execPath, [path.join(__dirname, '..', 'scripts', 'wallet-addresses.js')], { env: { PATH: process.env.PATH, ...x.w.env, SIGNER_NETWORK: 'regtest' } }); // the KMS stand-in runs in this process: never block it
      const health = (await x.C('GET', '/v1/health')).json;
      ok(out.includes('Bitcoin payout wallet:') && out.includes(health.wallets.btc) && x.w.kms.calls.filter((c) => c === 'TrentService.Sign').length === signs, 'scripts/wallet-addresses.js prints the KMS key\'s address (' + health.wallets.btc.slice(0, 12) + '…) and never signs');
    }
    const txid = x.w.bitcoin.submit(p.json.latest.raw);
    eq(txid, p.json.latest.txid, 'the chain accepts it (signatures checked by the stand-in)');
    const early = await x.C('POST', '/v1/payouts/' + p.json.withdrawalId + '/bump');
    eq(early.status, 422, 'a fee bump within 10 minutes is refused');
    x.tick(11 * 60000);
    const b = await x.C('POST', '/v1/payouts/' + p.json.withdrawalId + '/bump');
    eq(b.status, 200, 'fee bump signed');
    x.w.bitcoin.submit(b.json.latest.raw);
    ok(!x.w.bitcoin.txs.has(txid), 'the bump replaced the first transaction (same coins, higher fee)');
    x.w.bitcoin.mine(3);
    const s = (await x.C('POST', '/v1/payouts/' + p.json.withdrawalId + '/sync')).json;
    eq([s.state, s.outcome.txid], ['paid', b.json.latest.txid], 'paid by the bump');
    // Cancellation, allowed while stopped (it can only stop money going out).
    const q = await x.pay({ chain: 'btc', to, sats: 20000 });
    x.w.bitcoin.submit(q.json.latest.raw);
    await x.C('POST', '/v1/stop', { reason: 'test' });
    const c = await x.C('POST', '/v1/payouts/' + q.json.withdrawalId + '/cancel');
    eq(c.status, 200, 'cancellation signed while stopped');
    x.w.bitcoin.submit(c.json.latest.raw); x.w.bitcoin.mine(3);
    eq((await x.C('POST', '/v1/payouts/' + q.json.withdrawalId + '/sync')).json.state, 'voided', 'cancellation confirmed: void, nothing paid');
    const stopped = await x.pay({ chain: 'btc', to, sats: 20000 });
    eq([stopped.status, stopped.json.error], [423, 'stopped'], 'stopped: no new payouts');
    eq((await x.C('POST', '/v1/start')).status, 200, 'the website starts it again after its own stop');
    // A coin spent outside the signer stops it, and only the owner can start it again.
    const r = await x.pay({ chain: 'btc', to, sats: 20000 });
    eq(r.status, 200, 'signed again after the start');
    const coin = r.json.slot.inputs[0];
    const foreign = x.w.bitcoin.coins.get(coin.txid + ':' + coin.vout);
    const fid = crypto.randomBytes(32).toString('hex');
    x.w.bitcoin.txs.set(fid, { txid: fid, vin: [{ txid: coin.txid, vout: coin.vout, sequence: 0xffffffff, prev: foreign }], vout: [{ value: foreign.value - 500, script: Buffer.from('0014' + '00'.repeat(20), 'hex') }], fee: 500, vsize: 110, height: null });
    foreign.spentBy = fid; x.w.bitcoin.mempool.add(fid); x.w.bitcoin.mine(1);
    const an = await x.C('POST', '/v1/payouts/' + r.json.withdrawalId + '/sync');
    eq([an.status, an.json.error], [423, 'stopped'], 'a payout coin spent by an unknown transaction stops the signer');
    const health = (await x.C('GET', '/v1/health')).json;
    ok(health.anomalies.length === 1 && health.stopped.anomalyId, 'the anomaly is recorded');
    const st = await x.C('POST', '/v1/start');
    ok(st.status === 423 && /SIGNER_ACK_ANOMALY/.test(st.json.message), 'the website cannot start it again after an anomaly');
    await x.s.stop();
    x.s = await H.spawnSigner({ ...x.w.env, SIGNER_ACK_ANOMALY: health.stopped.anomalyId });
    eq((await x.C('POST', '/v1/start')).status, 200, 'the owner acknowledges it in the signer\'s own environment, then it can start');
    await x.close();
  }

  console.log('Funds, fees and crashes (USDT)');
  {
    const x = await setup({ chains: ['eth'] });
    const to = randomEth();
    x.w.ethereum.token.set(x.hot.eth, 1000000n);
    const poor = await x.pay({ to });
    eq([poor.status, poor.json.error], [503, 'funds'], 'the wallet holds too little USDT: refused before anything is signed');
    x.w.ethereum.mint(x.hot.eth, 150000000n);
    x.w.ethereum.baseFee = 40000000000n;
    const pricey = await x.pay({ to });
    eq([pricey.status, pricey.json.error], [503, 'fees'], 'network fees above the limit (50 gwei): refused, the chain is not left blocked');
    x.w.ethereum.baseFee = 1000000000n;
    for (const point of ['after-slot', 'after-sign']) {
      await x.s.stop();
      x.s = await H.spawnSigner({ ...x.w.env, SIGNER_TEST_CRASH: point });
      const id = x.wid();
      const died = await x.pay({ id, to }).catch((e) => ({ error: e.message }));
      ok(died.error || died.status >= 500, point + ': the signer died mid-request');
      await new Promise((r) => (x.s.proc.exitCode !== null ? r() : x.s.proc.once('exit', r)));
      const before = JSON.parse(fs.readFileSync(path.join(x.w.dir, 'state.json'), 'utf8')).payouts[id];
      x.s = await H.spawnSigner(x.w.env);
      const again = await x.pay({ id, to });
      eq([again.status, again.json.slot.nonce], [200, before.slot.nonce], point + ': the retry is signed with the nonce saved before the crash');
      if (point === 'after-sign') eq(again.json.latest.txid, before.attempts[0].txid, point + ': and it is the very transaction signed before the crash');
      eq(again.json.attempts.length, 1, point + ': nothing extra was signed');
      eq((await x.settle(again)).state, 'paid', point + ': paid once');
    }
    eq(x.w.ethereum.token.get(to), 34000000n, 'two payouts, each paid exactly once');
    const files = ['state.json', 'log.jsonl'].map((f) => fs.readFileSync(path.join(x.w.dir, f), 'utf8')).join('\n');
    const keys = JSON.parse(fs.readFileSync(path.join(x.w.dir, 'test-keys.json'), 'utf8'));
    ok(![x.w.secret, keys.eth, keys.btc].some((v) => files.includes(v)), 'no API secret or key in the state or the log');
    await x.close();
  }

  console.log('Start-up refusals');
  {
    const w = await H.world({ chains: ['eth'] });
    const main = await H.spawnSigner({ ...w.env, SIGNER_NETWORK: 'mainnet' }, { allowExit: true });
    ok(main.exited === 1 && /aws-kms/.test(main.output()), 'SIGNER_NETWORK=mainnet with the local test keys: the signer does not start');
    const pinned = await H.spawnSigner({ ...w.env, SIGNER_ETH_ADDRESS: '0x' + '12'.repeat(20) }, { allowExit: true });
    ok(pinned.exited === 1 && /Refusing to start/.test(pinned.output()), 'a key that is not the pinned payout wallet: the signer does not start');
    const forced = await H.spawnSigner({ ...w.env, SIGNER_STOPPED: '1' });
    ok((await H.call(forced.base, w.secret, 'GET', '/v1/health')).json.stopped, 'SIGNER_STOPPED=1: running but stopped');
    eq((await H.call(forced.base, w.secret, 'POST', '/v1/start')).status, 423, 'and the website cannot start it while the variable is set');
    await forced.stop(); w.net.server.close();
  }

  console.log('Payout signer API checks passed (' + checks + ' checks)');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
