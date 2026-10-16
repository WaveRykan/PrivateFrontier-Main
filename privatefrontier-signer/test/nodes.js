'use strict';
// The payout signer against REAL test-network software (optional; fake coins only, nothing leaves
// this machine):
//   Bitcoin   Bitcoin Core (bitcoind -regtest) validates every transaction the signer makes:
//             payouts to P2WPKH, Taproot, P2PKH and P2SH addresses, an RBF fee bump, a
//             cancellation, and recovery after the signer is killed half way.
//   Ethereum  ganache (a full EVM) runs a compiled 6-decimal test token (fixtures/TestUSDT.sol):
//             a payout, a fee bump that replaces it, a transfer that reverts on chain, a
//             cancellation, and a wallet used outside the signer (the signer must stop).
// It also checks the website's own on-chain verifier (privatefrontier-v2/lib/usdtCheck.js and
// lib/btcCheck.js) against what the real nodes report.
//
//   BITCOIND=/path/to/bitcoind GANACHE=/path/to/node_modules/ganache node test/nodes.js
// Without BITCOIND or GANACHE the matching half is skipped (it is not part of CI).
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const assert = require('node:assert/strict');
const H = require('./helpers/harness');
const tc = require('./helpers/testchain');
const { adapter } = require('./helpers/esplora-bitcoind');
const btc = require('../src/btc');
const eth = require('../src/eth');
const { secp256k1 } = require('@noble/curves/secp256k1');

let checks = 0;
const ok = (c, m) => { assert.ok(c, m); checks++; console.log('  ok  ' + m); };
const eq = (a, b, m) => { assert.deepEqual(a, b, m); checks++; console.log('  ok  ' + m); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const REG = { hrp: 'bcrt', p2pkh: 0x6f, p2sh: 0xc4 };
const WEBSITE = path.join(__dirname, '..', '..', 'privatefrontier-v2', 'lib');

async function startBitcoind(bin) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tbx-bitcoind-'));
  const rpcport = 20000 + Math.floor(Math.random() * 20000), user = 'u', pass = crypto.randomBytes(12).toString('hex');
  const proc = spawn(bin, ['-regtest', '-datadir=' + dir, '-server', '-txindex=1', '-listen=0', '-rpcport=' + rpcport, '-rpcuser=' + user, '-rpcpassword=' + pass, '-fallbackfee=0.0002', '-printtoconsole=0'], { stdio: 'ignore' });
  const rpc = async (method, params = [], wallet = '') => {
    const res = await fetch('http://127.0.0.1:' + rpcport + (wallet ? '/wallet/' + wallet : '/'), { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Basic ' + Buffer.from(user + ':' + pass).toString('base64') }, body: JSON.stringify({ jsonrpc: '1.0', id: 1, method, params }) });
    const j = await res.json();
    if (j.error) throw new Error(j.error.message);
    return j.result;
  };
  for (let i = 0; i < 100; i++) { try { await rpc('getblockcount'); break; } catch { await sleep(200); } }
  return { proc, rpc, dir, stop: () => { proc.kill('SIGTERM'); } };
}

async function bitcoinHalf(bin) {
  console.log('Bitcoin: bitcoind -regtest');
  const node = await startBitcoind(bin);
  const { rpc } = node;
  await rpc('createwallet', ['funder']);
  const mineTo = await rpc('getnewaddress', ['', 'bech32'], 'funder');
  const mine = (n) => rpc('generatetoaddress', [n, mineTo]);
  await mine(101);
  const esplora = await adapter(rpc);
  const w = await H.world({ chains: ['btc'], over: { SIGNER_BTC_API_URL: esplora.url, SIGNER_SANCTIONS_MAX_AGE_HOURS: '168' } });
  let s = await H.spawnSigner(w.env);
  let clock = Date.now();
  const tick = (ms = 31000) => (clock += ms);
  const C = (m, p, b) => H.call(s.base, w.secret, m, p, b, { testNow: clock });
  const health = (await C('GET', '/v1/health')).json;
  const hot = health.wallets.btc;
  ok(/^bcrt1q/.test(hot), 'the payout wallet is a native SegWit (P2WPKH) address: ' + hot);
  for (let i = 0; i < 3; i++) await rpc('sendtoaddress', [hot, 0.002], 'funder');
  await mine(1);
  const players = { p2wpkh: await rpc('getnewaddress', ['', 'bech32'], 'funder'), p2tr: await rpc('getnewaddress', ['', 'bech32m'], 'funder'), p2pkh: await rpc('getnewaddress', ['', 'legacy'], 'funder'), p2sh: await rpc('getnewaddress', ['', 'p2sh-segwit'], 'funder') };
  for (const a of Object.values(players)) await C('POST', '/v1/addresses', { userRef: 'usr_nodes', chain: 'btc', address: a });
  let n = 0;
  const wid = () => 'wdr_' + String(++n).padStart(16, '0');
  const pay = async (to, sats, opts = {}) => { tick(); const r = await C('POST', '/v1/payouts', { withdrawalId: opts.id || wid(), userRef: 'usr_nodes', chain: 'btc', to, payoutCents: 1000, amountCents: 1200, sats, ...(opts.code === false ? {} : { approvalCode: w.code(clock) }) }); return r; };
  const received = async (txid, address) => { const t = await rpc('getrawtransaction', [txid, 1]); return t.vout.filter((o) => o.scriptPubKey.address === address).reduce((a, o) => a + Math.round(o.value * 1e8), 0); };
  const websiteBtc = fs.existsSync(path.join(WEBSITE, 'btcCheck.js')) ? require(path.join(WEBSITE, 'btcCheck.js')) : null;
  // Pays every address type; Bitcoin Core accepts each transaction.
  for (const [type, address] of Object.entries(players)) {
    const r = await pay(address, 16000);
    eq(r.status, 200, type + ': signed (' + (r.json.message || r.json.state) + ')');
    const accepted = (await rpc('testmempoolaccept', [[r.json.latest.raw]]))[0];
    ok(accepted.allowed === true, type + ': Bitcoin Core accepts the transaction (testmempoolaccept)');
    const txid = await rpc('sendrawtransaction', [r.json.latest.raw]);
    eq(txid, r.json.latest.txid, type + ': the txid the signer reported is the real txid');
    eq(await received(txid, address), 16000, type + ': exactly 16000 sats to the player');
    await mine(3);
    const sy = await C('POST', '/v1/payouts/' + r.json.withdrawalId + '/sync');
    eq([sy.json.state, sy.json.outcome.confirmations >= 3], ['paid', true], type + ': paid once confirmed 3 times');
    if (websiteBtc) {
      const t1 = await (await fetch(esplora.url + '/tx/' + txid)).json(), tip = Number(await (await fetch(esplora.url + '/blocks/tip/height')).text());
      const v = websiteBtc.checkClaim({ txs: [t1, t1], tips: [tip, tip], address, sats: 16000, fromAddrs: [hot], notBeforeMs: Date.now() - 3600000, minConf: 3 });
      eq(v.state, 'verified', type + ': the website\'s verifier (btcCheck.checkClaim) agrees: ' + v.reason);
    }
  }
  // A day later (the 24-hour totals have rolled over).
  tick(25 * 3600000);
  // Fee bump (RBF) with the same coins: Bitcoin Core replaces the first transaction.
  const r1 = await pay(players.p2wpkh, 15000, { code: false });
  eq(r1.status, 200, 'second payout to a paid address older than 24 h: no code needed (' + (r1.json.approvedBy || r1.json.message) + ')');
  await rpc('sendrawtransaction', [r1.json.latest.raw]);
  tick(11 * 60000);
  const b1 = await C('POST', '/v1/payouts/' + r1.json.withdrawalId + '/bump');
  eq(b1.status, 200, 'fee bump signed');
  eq(JSON.stringify(b1.json.slot.inputs), JSON.stringify(r1.json.slot.inputs), 'the bump spends exactly the same coins');
  const bid = await rpc('sendrawtransaction', [b1.json.latest.raw]);
  const pool = await rpc('getrawmempool', []);
  ok(pool.includes(bid) && !pool.includes(r1.json.latest.txid), 'Bitcoin Core replaced the payout with the bump (BIP 125)');
  await mine(3);
  eq((await C('POST', '/v1/payouts/' + r1.json.withdrawalId + '/sync')).json.outcome.txid, bid, 'the bump is what got confirmed; recorded as paid');
  let orig = null; try { orig = await rpc('getrawtransaction', [r1.json.latest.txid === bid ? 'x' : r1.json.attempts[0].txid, 1]); } catch {}
  ok(!orig || !orig.blockhash, 'the replaced transaction can never be confirmed');
  // Cancellation: same coins back to the payout wallet; the player gets nothing.
  const c1 = await pay(players.p2tr, 14000, { code: false });
  await rpc('sendrawtransaction', [c1.json.latest.raw]);
  tick();
  const x1 = await C('POST', '/v1/payouts/' + c1.json.withdrawalId + '/cancel', { approvalCode: w.code(clock) });
  eq(x1.status, 200, 'cancellation signed with the owner\'s code');
  const xid = await rpc('sendrawtransaction', [x1.json.latest.raw]);
  const xt = await rpc('getrawtransaction', [xid, 1]);
  ok(xt.vout.every((o) => o.scriptPubKey.address === hot), 'the cancellation pays only the payout wallet');
  await mine(3);
  eq((await C('POST', '/v1/payouts/' + c1.json.withdrawalId + '/sync')).json.state, 'voided', 'cancellation confirmed: recorded as void (nothing paid)');
  // Killed right after the slot is saved: the restarted signer signs with the same coins.
  await s.stop();
  s = await H.spawnSigner({ ...w.env, SIGNER_TEST_CRASH: 'after-slot' });
  const crashId = wid();
  const dead = await pay(players.p2pkh, 13000, { id: crashId, code: false }).catch((e) => ({ error: e.message }));
  ok(dead.error || dead.status >= 500, 'the signer died after saving the slot (as in a power cut)');
  await new Promise((r) => (s.proc.exitCode !== null ? r() : s.proc.once('exit', r)));
  const saved = JSON.parse(fs.readFileSync(path.join(w.dir, 'state.json'), 'utf8')).payouts[crashId];
  ok(saved && saved.state === 'signing' && saved.slot.inputs.length, 'the slot was on disk before anything was signed');
  s = await H.spawnSigner(w.env);
  const again = await pay(players.p2pkh, 13000, { id: crashId, code: false });
  eq(again.status, 200, 'the same request after the restart is signed');
  eq(JSON.stringify(again.json.slot.inputs.map((i) => i.txid + ':' + i.vout)), JSON.stringify(saved.slot.inputs.map((i) => i.txid + ':' + i.vout)), 'with exactly the coins reserved before the crash');
  ok((await rpc('testmempoolaccept', [[again.json.latest.raw]]))[0].allowed, 'and Bitcoin Core accepts it');
  await rpc('sendrawtransaction', [again.json.latest.raw]); await mine(3); await C('POST', '/v1/payouts/' + crashId + '/sync');
  await s.stop(); esplora.server.close(); w.net.server.close(); node.stop();
}

async function ethereumHalf(ganacheDir) {
  console.log('Ethereum: ganache (EVM) with the compiled TestUSDT token');
  const ganache = require(ganacheDir);
  const g = ganache.server({ chain: { chainId: 31337, hardfork: 'london' }, logging: { quiet: true }, wallet: { totalAccounts: 1, defaultBalance: 1000 } });
  const gport = 30000 + Math.floor(Math.random() * 20000);
  await g.listen(gport, '127.0.0.1');
  const url = 'http://127.0.0.1:' + gport;
  let id = 0;
  const rpc = async (method, params = []) => { const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) }); const j = await res.json(); if (j.error) throw new Error(j.error.message); return j.result; };
  const [deployer] = await rpc('eth_accounts');
  const bytecode = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'TestUSDT.json'), 'utf8')).bytecode;
  const dep = await rpc('eth_sendTransaction', [{ from: deployer, data: bytecode, gas: '0x2dc6c0' }]);
  const contract = (await rpc('eth_getTransactionReceipt', [dep])).contractAddress.toLowerCase();
  const sel = (sig) => eth.keccak(Buffer.from(sig)).subarray(0, 4).toString('hex');
  const word = (v) => BigInt(v).toString(16).padStart(64, '0');
  const callAs = async (data) => { const h = await rpc('eth_sendTransaction', [{ from: deployer, to: contract, data, gas: '0x30d40' }]); return rpc('eth_getTransactionReceipt', [h]); };
  const balanceOf = async (a) => BigInt(await rpc('eth_call', [{ to: contract, data: '0x70a08231' + word(a) }, 'latest']));
  const w = await H.world({ chains: ['eth'], over: { SIGNER_ETH_RPC_URL: url, SIGNER_ETH_CHAIN_ID: '31337', SIGNER_USDT_CONTRACT: contract, SIGNER_SANCTIONS_MAX_AGE_HOURS: '168' } });
  const s = await H.spawnSigner(w.env);
  let clock = Date.now();
  const tick = (ms = 31000) => (clock += ms);
  const C = (m, p, b) => H.call(s.base, w.secret, m, p, b, { testNow: clock });
  const hot = (await C('GET', '/v1/health')).json.wallets.eth;
  await callAs('0x' + sel('mint(address,uint256)') + word(hot) + word(150000000n));
  await rpc('eth_sendTransaction', [{ from: deployer, to: hot, value: '0x' + (10n ** 18n).toString(16) }]);
  eq(await balanceOf(hot), 150000000n, 'the payout wallet holds 150 test USDT');
  const player = '0x' + crypto.randomBytes(20).toString('hex');
  await C('POST', '/v1/addresses', { userRef: 'usr_nodes', chain: 'eth', address: player });
  const mine = async (k) => { for (let i = 0; i < k; i++) await rpc('evm_mine'); };
  let n = 0;
  const pay = async (cents, opts = {}) => { tick(); return C('POST', '/v1/payouts', { withdrawalId: 'wdr_e' + String(++n).padStart(15, '0'), userRef: 'usr_nodes', chain: 'eth', to: player, payoutCents: cents, amountCents: cents + 300, ...(opts.code === false ? {} : { approvalCode: w.code(clock) }) }); };
  const usdt = fs.existsSync(path.join(WEBSITE, 'usdtCheck.js')) ? require(path.join(WEBSITE, 'usdtCheck.js')) : null;
  // A payout, executed by the EVM.
  const p1 = await pay(1700);
  eq(p1.status, 200, 'USDT payout signed');
  const h1 = await rpc('eth_sendRawTransaction', [p1.json.latest.raw]);
  eq(h1, p1.json.latest.txid, 'the hash the signer reported is the real hash');
  const rc1 = await rpc('eth_getTransactionReceipt', [h1]);
  eq([rc1.status, await balanceOf(player)], ['0x1', 17000000n], 'the EVM executed transfer(): exactly 17 USDT reached the player');
  eq(rc1.from.toLowerCase(), hot, 'sent from the payout wallet');
  await mine(12);
  eq((await C('POST', '/v1/payouts/' + p1.json.withdrawalId + '/sync')).json.state, 'paid', 'paid after 12 confirmations');
  if (usdt) {
    const ev = { chainId: await rpc('eth_chainId'), receipt: rc1, block: await rpc('eth_getBlockByNumber', [rc1.blockNumber, false]), latest: await rpc('eth_blockNumber') };
    const v = usdt.check(ev, { txHash: h1, address: player, payoutCents: 1700, notBeforeMs: 0, from: hot, chainId: '0x7a69', contract });
    eq(v.state, 'verified', 'the website\'s verifier (usdtCheck.check) agrees on the real receipt: ' + v.reason);
  }
  // Fee bump: the miner is paused, the bump replaces the payout in the pool, only one is mined.
  tick(25 * 3600000);
  await rpc('miner_stop');
  const p2 = await pay(1500, { code: false });
  eq(p2.status, 200, 'second payout to a paid, 24 h old address: no code needed');
  await rpc('eth_sendRawTransaction', [p2.json.latest.raw]);
  tick(11 * 60000);
  const b2 = await C('POST', '/v1/payouts/' + p2.json.withdrawalId + '/bump');
  eq(b2.status, 200, 'fee bump signed with the same nonce');
  await rpc('eth_sendRawTransaction', [b2.json.latest.raw]);
  await rpc('miner_start'); await mine(13);
  const r2 = await rpc('eth_getTransactionReceipt', [b2.json.latest.txid]);
  ok(r2 && r2.status === '0x1', 'the EVM mined the replacement');
  eq(await balanceOf(player), 32000000n, 'the player received the second payout exactly once (17 + 15 USDT)');
  eq((await C('POST', '/v1/payouts/' + p2.json.withdrawalId + '/sync')).json.outcome.txid, b2.json.latest.txid, 'recorded as paid by the bump');
  // A transfer that reverts on chain (the token freezes the player, like USDT's blacklist).
  tick(24 * 3600000);
  const p3 = await pay(1000, { code: false });
  eq(p3.status, 200, 'third payout signed (' + (p3.json.message || p3.json.state) + ')');
  await callAs('0x' + sel('freeze(address,bool)') + word(player) + word(1));
  const h3 = await rpc('eth_sendRawTransaction', [p3.json.latest.raw]).catch((e) => e.message);
  const rc3 = await rpc('eth_getTransactionReceipt', [p3.json.latest.txid]);
  eq(rc3 && rc3.status, '0x0', 'the transfer reverted on chain (status 0): ' + String(h3).slice(0, 20));
  eq(await balanceOf(player), 32000000n, 'nothing moved');
  await mine(12);
  eq((await C('POST', '/v1/payouts/' + p3.json.withdrawalId + '/sync')).json.state, 'reverted', 'recorded as reverted (nonce used, nothing paid)');
  await callAs('0x' + sel('freeze(address,bool)') + word(player) + word(0));
  // Cancellation: same nonce, 0 ETH to itself.
  await rpc('miner_stop');
  const p4 = await pay(1000, { code: false });
  await rpc('eth_sendRawTransaction', [p4.json.latest.raw]);
  tick();
  const x4 = await C('POST', '/v1/payouts/' + p4.json.withdrawalId + '/cancel', { approvalCode: w.code(clock) });
  eq(x4.status, 200, 'cancellation signed');
  await rpc('eth_sendRawTransaction', [x4.json.latest.raw]);
  await rpc('miner_start'); await mine(13);
  eq(await balanceOf(player), 32000000n, 'the cancellation took the nonce: the player received nothing');
  eq((await C('POST', '/v1/payouts/' + p4.json.withdrawalId + '/sync')).json.state, 'voided', 'recorded as void');
  // The payout key used outside the signer: the signer stops itself.
  const key = JSON.parse(fs.readFileSync(path.join(w.dir, 'test-keys.json'), 'utf8')).eth;
  const nonce = Number(BigInt(await rpc('eth_getTransactionCount', [hot, 'latest'])));
  const t = { chainId: 31337n, nonce: BigInt(nonce), maxPriorityFeePerGas: 1000000000n, maxFeePerGas: 50000000000n, gas: 21000n, to: hot, value: 0n, data: Buffer.alloc(0) };
  const sig = secp256k1.sign(eth.signingHash(t), Uint8Array.from(Buffer.from(key, 'hex')), { lowS: true });
  await rpc('eth_sendRawTransaction', ['0x' + eth.encodeSigned(t, { yParity: sig.recovery, r: sig.r, s: sig.s }).toString('hex')]);
  const p5 = await pay(1000, { code: false });
  eq([p5.status, p5.json.error], [423, 'stopped'], 'a nonce used outside the signer stops it');
  ok((await C('GET', '/v1/health')).json.stopped, 'and it stays stopped until the owner looks');
  await s.stop(); w.net.server.close(); await g.close();
}

(async () => {
  const bin = process.env.BITCOIND, gan = process.env.GANACHE;
  if (!bin && !gan) { console.log('test/nodes.js skipped: set BITCOIND and/or GANACHE (see the header).'); return; }
  if (bin) await bitcoinHalf(bin); else console.log('Bitcoin half skipped (no BITCOIND).');
  if (gan) await ethereumHalf(gan); else console.log('Ethereum half skipped (no GANACHE).');
  console.log('Payout signer real-node checks passed (' + checks + ' checks)');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
