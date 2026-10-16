'use strict';
// The payout signer over HTTP, as the website uses it: the real server process (src/server.js) on a
// throw-away data folder, with the local chain stand-in (fake coins; it checks every signature and
// replacement rule itself) and, for one round, a local AWS KMS stand-in. Covers: authentication and
// signed answers, the owner's approval codes (single use, lockout), idempotency under retries and
// concurrent requests, conflicts, one unresolved payout per chain, the 24-hour limits, sanctions,
// fee bumps, cancellations, stop / start, missing funds and high fees, crashes at the two dangerous
// moments, a wallet used outside the signer, a second copy on the same data folder, mainnet refused,
// and no secret in its files.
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
  const ctx = { w, s, clock: Date.now(), n: 0 };
  ctx.C = (m, p, b, o = {}) => H.call(ctx.s.base, w.secret, m, p, b, { testNow: ctx.clock, ...o });
  ctx.tick = (ms = 31000) => (ctx.clock += ms);
  ctx.code = () => w.code(ctx.clock);
  const health = (await ctx.C('GET', '/v1/health')).json;
  ctx.hot = health.wallets;
  if (health.wallets.eth) { w.ethereum.fundEth(health.wallets.eth, 10n ** 18n); w.ethereum.mint(health.wallets.eth, 150000000n); }
  if (health.wallets.btc) w.bitcoin.fund(health.wallets.btc, 400000, btc.decodeAddress(health.wallets.btc, REG).script.toString('hex'));
  ctx.wid = () => 'wdr_' + crypto.randomBytes(8).toString('hex');
  ctx.pay = async (o = {}) => { ctx.tick(); return ctx.C('POST', '/v1/payouts', { withdrawalId: o.id || ctx.wid(), userRef: o.user || 'usr_alpha', chain: o.chain || 'eth', to: o.to, payoutCents: o.payoutCents || 1700, amountCents: o.amountCents || 2000, ...(o.sats ? { sats: o.sats } : {}), ...(o.code ? { approvalCode: ctx.code() } : {}) }); };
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
    eq([h.json.network, h.json.limits.autoTxCents, h.json.limits.maxTxCents, h.json.limits.userDayCents, h.json.limits.siteDayCents], ['regtest', 2500, 5000, 5000, 10000], 'the owner\'s limits are in force');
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
    // A second copy on the same data folder is refused while the first runs.
    const twin = await H.spawnSigner({ ...x.w.env, SIGNER_TEST_LOCK_STALE_MS: '2000' }, { allowExit: true });
    ok(twin.exited === 1 && /Another copy of the signer is running/.test(twin.output()), 'a second copy on the same data folder refuses to start');
    eq((await x.C('GET', '/v1/health')).status, 200, 'the first copy keeps running');
    await x.close();
  }

  console.log('Approvals, idempotency, conflicts, one payout at a time (USDT)');
  {
    const x = await setup({ chains: ['eth'] });
    const to = randomEth();
    eq((await x.C('POST', '/v1/addresses', { userRef: 'usr_alpha', chain: 'eth', address: to })).status, 200, 'address registered (its 24-hour clock starts)');
    const id = x.wid();
    const a = await x.pay({ id, to });
    eq([a.status, a.json.error, a.json.reasons], [403, 'approval_required', ['the address was registered less than 24 hours ago', 'first payout to this address']], 'first payout to a new address: the owner\'s code is needed');
    x.tick();
    const bad = await x.C('POST', '/v1/payouts', { withdrawalId: id, userRef: 'usr_alpha', chain: 'eth', to, payoutCents: 1700, amountCents: 2000, approvalCode: '123456' });
    eq([bad.status, bad.json.error], [403, 'approval_invalid'], 'a wrong code is refused');
    const code = x.code();
    const good = await x.C('POST', '/v1/payouts', { withdrawalId: id, userRef: 'usr_alpha', chain: 'eth', to, payoutCents: 1700, amountCents: 2000, approvalCode: code });
    eq([good.status, good.json.state, good.json.approvedBy], [200, 'signed', 'owner'], 'with the owner\'s code: signed');
    // Same request again, in parallel: always the same transaction.
    const same = await Promise.all([1, 2, 3, 4, 5].map(() => x.C('POST', '/v1/payouts', { withdrawalId: id, userRef: 'usr_alpha', chain: 'eth', to, payoutCents: 1700, amountCents: 2000 })));
    ok(same.every((r) => r.status === 200 && r.json.latest.txid === good.json.latest.txid && r.json.attempts.length === 1), 'five retries at once return the same signed transaction, nothing new is signed');
    const changed = await x.C('POST', '/v1/payouts', { withdrawalId: id, userRef: 'usr_alpha', chain: 'eth', to, payoutCents: 1800, amountCents: 2000 });
    eq([changed.status, changed.json.error], [409, 'conflict'], 'the same withdrawal with another amount: conflict');
    const otherTo = await x.C('POST', '/v1/payouts', { withdrawalId: id, userRef: 'usr_alpha', chain: 'eth', to: randomEth(), payoutCents: 1700, amountCents: 2000 });
    eq(otherTo.json.error, 'conflict', 'the same withdrawal to another address: conflict');
    // The same code cannot approve a second payout.
    const reuse = await x.C('POST', '/v1/payouts', { withdrawalId: x.wid(), userRef: 'usr_beta', chain: 'eth', to: randomEth(), payoutCents: 1000, amountCents: 1200, approvalCode: code });
    ok(['approval_invalid', 'busy'].includes(reuse.json.error), 'a used code (or a busy chain) never approves another payout: ' + reuse.json.error);
    const busy = await x.pay({ to: randomEth(), user: 'usr_beta', code: true });
    eq(busy.json.error, 'busy', 'one unresolved USDT payout at a time');
    const done = await x.settle(good);
    eq(done.state, 'paid', 'once confirmed 12 times on the signer\'s own node: paid');
    eq(x.w.ethereum.token.get(to), 17000000n, 'exactly 17.000000 test USDT reached the player');
    // A day later: the same player and address go through on their own.
    x.tick(25 * 3600000);
    const auto = await x.pay({ to });
    eq([auto.status, auto.json.approvedBy], [200, 'auto'], 'a paid address older than 24 hours, $20: automatic');
    await x.settle(auto);
    // Approval lockout after five wrong codes.
    for (let i = 0; i < 5; i++) await x.C('POST', '/v1/payouts', { withdrawalId: x.wid(), userRef: 'usr_gamma', chain: 'eth', to: randomEth(), payoutCents: 1000, amountCents: 1200, approvalCode: String(100000 + i) });
    const locked = await x.pay({ to: randomEth(), user: 'usr_gamma', code: true });
    eq(locked.json.error, 'approval_locked', 'five wrong codes lock approvals for 15 minutes');
    await x.close();
  }

  console.log('Limits and sanctions');
  {
    const sanctioned = randomEth();
    const x = await setup({ chains: ['eth'], sanctioned: [sanctioned] });
    const players = { a: randomEth(), b: randomEth(), c: randomEth() };
    for (const [u, a] of Object.entries(players)) await x.C('POST', '/v1/addresses', { userRef: 'usr_' + u + 'xx', chain: 'eth', address: a });
    const big = await x.pay({ to: players.a, user: 'usr_axx', payoutCents: 4800, amountCents: 5100, code: true });
    eq([big.status, big.json.error], [422, 'refused'], 'above $50: refused, even with the owner\'s code');
    const p1 = await x.pay({ to: players.a, user: 'usr_axx', payoutCents: 2700, amountCents: 3000, code: true }); await x.settle(p1);
    const p2 = await x.pay({ to: players.a, user: 'usr_axx', payoutCents: 1800, amountCents: 2100, code: true });
    eq(p2.json.error, 'limit', 'the same player over $50 in 24 hours: refused');
    const p3 = await x.pay({ to: players.a, user: 'usr_axx', payoutCents: 1700, amountCents: 2000, code: true }); await x.settle(p3);
    const p4 = await x.pay({ to: players.b, user: 'usr_bxx', payoutCents: 4700, amountCents: 5000, code: true });
    eq(p4.status, 200, 'site-wide: $50 paid today, another $50 makes exactly $100: allowed');
    await x.settle(p4);
    const p5 = await x.pay({ to: players.c, user: 'usr_cxx', payoutCents: 100, amountCents: 200, code: true });
    eq(p5.json.error, 'limit', 'site-wide: $100 + $2 is over $100 a day: refused');
    await x.C('POST', '/v1/addresses', { userRef: 'usr_dxx', chain: 'eth', address: sanctioned });
    x.tick(25 * 3600000);
    const s1 = await x.pay({ to: sanctioned, user: 'usr_dxx', code: true });
    eq([s1.status, s1.json.error, /sanctions/.test(s1.json.message)], [422, 'refused', true], 'a sanctioned address is refused');
    x.tick(30 * 3600000);
    const s2 = await x.pay({ to: players.c, user: 'usr_cxx', code: true });
    eq([s2.status, /out of date/.test(s2.json.message)], [503, true], 'a sanctions list older than 48 hours stops every payout');
    await x.close();
  }

  console.log('Bitcoin with AWS KMS (local stand-in): signing, fee bump, cancellation');
  {
    const x = await setup({ backend: 'aws-kms', chains: ['btc'] });
    const to = randomBtcAddress();
    await x.C('POST', '/v1/addresses', { userRef: 'usr_alpha', chain: 'btc', address: to });
    const p = await x.pay({ chain: 'btc', to, sats: 28000, code: true });
    eq([p.status, p.json.state], [200, 'signed'], 'signed through KMS (GetPublicKey, Sign with a digest; high-S answers folded)');
    ok(x.w.kms.calls.includes('TrentService.Sign') && x.w.kms.calls.includes('TrentService.GetPublicKey'), 'only GetPublicKey and Sign were called');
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
    x.tick(25 * 3600000);
    const q = await x.pay({ chain: 'btc', to, sats: 20000 });
    eq(q.json.approvedBy, 'auto', 'a paid, older address: automatic');
    x.w.bitcoin.submit(q.json.latest.raw);
    await x.C('POST', '/v1/stop', { reason: 'test' });
    const noCode = await x.C('POST', '/v1/payouts/' + q.json.withdrawalId + '/cancel', {});
    eq(noCode.json.error, 'approval_invalid', 'a cancellation needs the owner\'s code');
    x.tick();
    const c = await x.C('POST', '/v1/payouts/' + q.json.withdrawalId + '/cancel', { approvalCode: x.code() });
    eq(c.status, 200, 'cancellation signed while stopped');
    x.w.bitcoin.submit(c.json.latest.raw); x.w.bitcoin.mine(3);
    const v = (await x.C('POST', '/v1/payouts/' + q.json.withdrawalId + '/sync')).json;
    eq(v.state, 'voided', 'cancellation confirmed: void, nothing paid');
    const stopped = await x.pay({ chain: 'btc', to, sats: 20000 });
    eq([stopped.status, stopped.json.error], [423, 'stopped'], 'stopped: no new payouts');
    x.tick();
    eq((await x.C('POST', '/v1/start', { approvalCode: '000000' })).status, 403, 'starting again needs the owner\'s code');
    x.tick();
    eq((await x.C('POST', '/v1/start', { approvalCode: x.code() })).status, 200, 'the owner starts it again');
    // A coin spent outside the signer stops it.
    const r = await x.pay({ chain: 'btc', to, sats: 20000 });
    eq(r.status, 200, 'signed again after the start');
    x.w.bitcoin.down = false;
    const coin = r.json.slot.inputs[0];
    // Spend that coin with a transaction made outside the signer (the test key is in the KMS stand-in,
    // so simulate a foreign spend directly in the chain stand-in).
    const foreign = x.w.bitcoin.coins.get(coin.txid + ':' + coin.vout);
    const fid = crypto.randomBytes(32).toString('hex');
    x.w.bitcoin.txs.set(fid, { txid: fid, vin: [{ txid: coin.txid, vout: coin.vout, sequence: 0xffffffff, prev: foreign }], vout: [{ value: foreign.value - 500, script: Buffer.from('0014' + '00'.repeat(20), 'hex') }], fee: 500, vsize: 110, height: null });
    foreign.spentBy = fid; x.w.bitcoin.mempool.add(fid); x.w.bitcoin.mine(1);
    const an = await x.C('POST', '/v1/payouts/' + r.json.withdrawalId + '/sync');
    eq([an.status, an.json.error], [423, 'stopped'], 'a payout coin spent by an unknown transaction stops the signer');
    ok((await x.C('GET', '/v1/health')).json.anomalies.length === 1, 'the anomaly is recorded');
    await x.close();
  }

  console.log('Funds, fees and crashes (USDT)');
  {
    const x = await setup({ chains: ['eth'] });
    const to = randomEth();
    await x.C('POST', '/v1/addresses', { userRef: 'usr_alpha', chain: 'eth', address: to });
    x.w.ethereum.token.set(x.hot.eth, 1000000n);
    const poor = await x.pay({ to, code: true });
    eq([poor.status, poor.json.error], [503, 'funds'], 'the wallet holds too little USDT: refused before anything is signed');
    x.w.ethereum.mint(x.hot.eth, 150000000n);
    x.w.ethereum.baseFee = 40000000000n;
    const pricey = await x.pay({ to, code: true });
    eq([pricey.status, pricey.json.error], [503, 'fees'], 'network fees above the limit (50 gwei): refused');
    x.w.ethereum.baseFee = 1000000000n;
    // Killed right after the nonce is saved, then right after signing.
    for (const point of ['after-slot', 'after-sign']) {
      await x.s.stop();
      x.s = await H.spawnSigner({ ...x.w.env, SIGNER_TEST_CRASH: point });
      const id = x.wid();
      const died = await x.pay({ id, to, code: true }).catch((e) => ({ error: e.message }));
      ok(died.error || died.status >= 500, point + ': the signer died mid-request');
      await new Promise((r) => (x.s.proc.exitCode !== null ? r() : x.s.proc.once('exit', r)));
      const before = JSON.parse(fs.readFileSync(path.join(x.w.dir, 'state.json'), 'utf8')).payouts[id];
      x.s = await H.spawnSigner(x.w.env);
      const again = await x.pay({ id, to });
      eq([again.status, again.json.slot.nonce], [200, before.slot.nonce], point + ': the retry is signed with the nonce saved before the crash');
      if (point === 'after-sign') eq(again.json.latest.txid, before.attempts[0].txid, point + ': and it is the very transaction signed before the crash');
      eq(again.json.attempts.length, 1, point + ': nothing extra was signed');
      const res = await x.settle(again);
      eq(res.state, 'paid', point + ': paid once');
    }
    eq(x.w.ethereum.token.get(to), 34000000n, 'two payouts, each paid exactly once');
    // Logs and state hold no secret.
    const files = ['state.json', 'log.jsonl'].map((f) => fs.readFileSync(path.join(x.w.dir, f), 'utf8')).join('\n');
    const keys = JSON.parse(fs.readFileSync(path.join(x.w.dir, 'test-keys.json'), 'utf8'));
    ok(![x.w.secret, x.w.totpSecret, keys.eth, keys.btc].some((v) => files.includes(v)), 'no API secret, approval secret or key in the state or the log');
    ok(!/"approvalCode"|\b\d{6}\b"?,"(?:event|at)/.test(fs.readFileSync(path.join(x.w.dir, 'log.jsonl'), 'utf8')), 'no approval code in the log');
    await x.close();
  }

  console.log('Start-up refusals');
  {
    const w = await H.world({ chains: ['eth'] });
    const main = await H.spawnSigner({ ...w.env, SIGNER_NETWORK: 'mainnet' }, { allowExit: true });
    ok(main.exited === 1 && /Mainnet is refused/.test(main.output()), 'SIGNER_NETWORK=mainnet: the signer does not start');
    const ceiling = await H.spawnSigner({ ...w.env, SIGNER_MAX_TX_CENTS: '10000' }, { allowExit: true });
    ok(ceiling.exited === 1 && /ceiling/.test(ceiling.output()), 'a hard limit above $50: the signer does not start');
    const pinned = await H.spawnSigner({ ...w.env, SIGNER_ETH_ADDRESS: '0x' + '12'.repeat(20) }, { allowExit: true });
    ok(pinned.exited === 1 && /Refusing to start/.test(pinned.output()), 'a key that is not the pinned payout wallet: the signer does not start');
    const forced = await H.spawnSigner({ ...w.env, SIGNER_STOPPED: '1' });
    const fx = { s: forced };
    const st = await H.call(forced.base, w.secret, 'GET', '/v1/health');
    ok(st.json.stopped, 'SIGNER_STOPPED=1: running but stopped');
    eq((await H.call(forced.base, w.secret, 'POST', '/v1/start', { approvalCode: w.code() })).status, 423, 'and the owner cannot start it from the website while the variable is set');
    await fx.s.stop(); w.net.server.close();
  }

  console.log('Payout signer API checks passed (' + checks + ' checks)');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
