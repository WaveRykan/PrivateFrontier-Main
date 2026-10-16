'use strict';
// The payout signer's pieces on their own, against published test vectors where they exist:
// BIP 143 (SegWit signature digest), BIP 173 / 350 (addresses), AWS Signature V4 ("get-vanilla");
// plus Ethereum signing round trips, low-S folding of KMS-style
// signatures, the configuration rules (mainnet only with KMS, pins and Tether's contract) and the
// policy rules. No network.
const assert = require('node:assert/strict');
const crypto = require('crypto');
const btc = require('../src/btc');
const eth = require('../src/eth');
const ecdsa = require('../src/ecdsa');
const sigv4 = require('../src/sigv4');
const auth = require('../src/auth');
const config = require('../src/config');
const policy = require('../src/policy');
const sanctions = require('../src/sanctions');
const { secp256k1 } = require('@noble/curves/secp256k1');

let checks = 0;
const ok = (c, m) => { assert.ok(c, m); checks++; };
const eq = (a, b, m) => { assert.deepEqual(a, b, m); checks++; };
const throws = (fn, re, m) => { assert.throws(fn, re, m); checks++; };

// ---- BIP 143 native P2WPKH example ----
{
  const pub = Buffer.from('025476c2e83188368da1ff3e292e7acafcdb3566bb0ad253f62fc70f07aeee6357', 'hex');
  const rev = (h) => Buffer.from(h, 'hex').reverse().toString('hex');
  const tx = { version: 1, locktime: 0x11, inputs: [{ txid: rev('fff7f7881a8099afa6940d42d1e7f6362bec38171ea3edf433541db4e4ad969f'), vout: 0, sequence: 0xffffffee, value: 0 }, { txid: rev('ef51e1b804cc89d182d279655c3aa89e815b1b309fe287d9b2b55d57b90ec68a'), vout: 1, sequence: 0xffffffff, value: 600000000 }], outputs: [{ value: 112340000, script: Buffer.from('76a9148280b37df378db99f66f85c95a783a76ac7a6d5988ac', 'hex') }, { value: 223450000, script: Buffer.from('76a9143bde42dbee7e4dbe6a21b2d50ce2f0167faa815988ac', 'hex') }] };
  eq(btc.sighash(tx, 1, pub).toString('hex'), 'c37af31116d1b27caf68aae9e3ac82f1477929014d5b917657d0eb49478cb670', 'BIP 143 digest matches the published vector');
  eq(btc.serialize(tx, false).toString('hex').slice(0, 20), '0100000002fff7f7881a', 'transaction serialization');
}
// ---- addresses (BIP 173 / 350 vectors) ----
{
  const main = { hrp: 'bc', p2pkh: 0, p2sh: 5 }, reg = config.NETWORKS.regtest.btc, test = config.NETWORKS.testnet.btc;
  eq(btc.decodeAddress('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', main).script.toString('hex'), '0014751e76e8199196d454941c45d1b3a323f1433bd6', 'BIP 173 P2WPKH');
  eq(btc.decodeAddress('bc1p0xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqzk5jj0', main).type, 'p2tr', 'BIP 350 Taproot');
  throws(() => btc.decodeAddress('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', test), /network/, 'a mainnet address is refused on testnet');
  throws(() => btc.decodeAddress('tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx', reg), /network/, 'a testnet address is refused on regtest');
  throws(() => btc.decodeAddress('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t5', main), /not a valid/, 'a bad checksum is refused');
  throws(() => btc.decodeAddress('bc1zw508d6qejxtdg4y5r3zarvaryvqyzf3du', main), /not a valid/, 'a future witness version is refused');
  const pub = Buffer.from(secp256k1.getPublicKey(secp256k1.utils.randomPrivateKey(), true));
  const a = btc.p2wpkhAddress(pub, test);
  eq(btc.decodeAddress(a, test).script.toString('hex'), btc.p2wpkhScript(pub).toString('hex'), 'payout wallet address round trip');
}
// ---- signing round trips ----
{
  const priv = secp256k1.utils.randomPrivateKey(), pub = Buffer.from(secp256k1.getPublicKey(priv, true));
  const signer = async (d) => { const s = secp256k1.sign(d, priv, { lowS: true }); return { r: s.r, s: s.s }; };
  const t = { chainId: 11155111n, nonce: 7n, maxPriorityFeePerGas: 1000000000n, maxFeePerGas: 30000000000n, gas: 65000n, to: '0x' + 'ab'.repeat(20), value: 0n, data: eth.transferData('0x' + 'cd'.repeat(20), 21750000n) };
  eth.sign(t, pub, signer).then((signed) => {
    const back = eth.decodeSigned(signed.raw);
    eq([back.from, back.nonce, back.chainId, back.to, back.data.toString('hex')], [eth.addressOf(pub), 7n, 11155111n, t.to, t.data.toString('hex')], 'EIP-1559 USDT transfer: signed, decoded, sender recovered');
    eq(back.data.subarray(0, 4).toString('hex'), 'a9059cbb', 'calls transfer(address,uint256)');
    eq(signed.hash, eth.txHash(Buffer.from(signed.raw.slice(2), 'hex')), 'hash is keccak of the signed bytes');
  });
  // A KMS-style high-S signature is folded to low S and still verifies.
  const d = crypto.randomBytes(32), sig = secp256k1.sign(d, priv, { lowS: true });
  const high = new secp256k1.Signature(sig.r, secp256k1.CURVE.n - sig.s);
  const folded = ecdsa.fromDer(high.toDERRawBytes());
  ok(folded.s === sig.s && ecdsa.verify(d, folded, pub), 'a high-S DER signature is folded to low S and verifies');
  ok(!ecdsa.verify(d, { r: sig.r, s: secp256k1.CURVE.n - sig.s }, pub), 'a high-S signature is never accepted as is');
  ok(!ecdsa.verify(crypto.randomBytes(32), folded, pub), 'a signature of another digest does not verify');
  eq(ecdsa.recoveryBit(d, folded, pub), sig.recovery, 'recovery bit found from the public key');
}
// ---- SigV4 (AWS published vector) ----
eq(sigv4.sign({ method: 'GET', url: 'https://example.amazonaws.com/', region: 'us-east-1', service: 'service', accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY', now: new Date('2015-08-30T12:36:00Z') }).signature, '5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31', 'AWS SigV4 get-vanilla vector');
// ---- request authentication ----
{
  const secret = crypto.randomBytes(24).toString('hex'), cache = new auth.NonceCache(), now = Date.now();
  const h = auth.signRequest(secret, 'POST', '/v1/payouts', '{"a":1}', now);
  eq(auth.verifyRequest(secret, cache, { method: 'POST', path: '/v1/payouts', headers: h, body: '{"a":1}', nowMs: now }), '', 'a signed request is accepted');
  eq(auth.verifyRequest(secret, cache, { method: 'POST', path: '/v1/payouts', headers: h, body: '{"a":1}', nowMs: now }), 'replayed', 'the same request again is refused');
  const h2 = auth.signRequest(secret, 'POST', '/v1/payouts', '{"a":1}', now);
  eq(auth.verifyRequest(secret, cache, { method: 'POST', path: '/v1/payouts', headers: h2, body: '{"a":2}', nowMs: now }), 'unauthenticated', 'a changed body is refused');
  eq(auth.verifyRequest(secret, cache, { method: 'POST', path: '/v1/stop', headers: auth.signRequest(secret, 'POST', '/v1/stop', '', now - 120000), body: '', nowMs: now }), 'stale', 'an old request is refused');
  eq(auth.verifyRequest('x'.repeat(48), cache, { method: 'POST', path: '/v1/stop', headers: auth.signRequest(secret, 'POST', '/v1/stop', '', now), body: '', nowMs: now }), 'unauthenticated', 'another secret is refused');
}
// ---- configuration ----
{
  const base = { SIGNER_NETWORK: 'testnet', SIGNER_API_SECRET: 'k'.repeat(40), SIGNER_KEY_BACKEND: 'local-test', SIGNER_BTC_API_URL: 'https://mempool.space/testnet/api' };
  const withEnv = (over, fn) => { const keep = { ...process.env }; for (const k of Object.keys(process.env)) if (k.startsWith('SIGNER_')) delete process.env[k]; Object.assign(process.env, base, over); try { return fn(); } finally { for (const k of Object.keys(process.env)) if (!(k in keep)) delete process.env[k]; Object.assign(process.env, keep); } };
  // Mainnet: only with managed keys, pinned wallets and Tether's own contract.
  const MAIN = { SIGNER_NETWORK: 'mainnet', SIGNER_KEY_BACKEND: 'aws-kms', SIGNER_BTC_API_URL: 'https://mempool.space/api', SIGNER_BTC_ADDRESS: 'bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4', SIGNER_ETH_RPC_URL: 'https://eth.example', SIGNER_ETH_ADDRESS: '0x' + '12'.repeat(20) };
  throws(() => withEnv({ ...MAIN, SIGNER_KEY_BACKEND: 'local-test' }, () => config.load()), /aws-kms/, 'mainnet with the local test keys is refused');
  throws(() => withEnv({ ...MAIN, SIGNER_KMS_ENDPOINT: 'http://127.0.0.1:9/' }, () => config.load()), /tests only/, 'mainnet with a KMS stand-in is refused');
  throws(() => withEnv({ ...MAIN, SIGNER_BTC_ADDRESS: '' }, () => config.load()), /SIGNER_BTC_ADDRESS/, 'mainnet without the pinned Bitcoin wallet is refused');
  throws(() => withEnv({ ...MAIN, SIGNER_ETH_ADDRESS: '' }, () => config.load()), /SIGNER_ETH_ADDRESS/, 'mainnet without the pinned USDT wallet is refused');
  throws(() => withEnv({ ...MAIN, SIGNER_USDT_CONTRACT: '0x' + '11'.repeat(20) }, () => config.load()), /Tether/, 'mainnet with another token contract is refused');
  throws(() => withEnv({ ...MAIN, SIGNER_SANCTIONS_URL: 'http://127.0.0.1:1/sdn.csv' }, () => config.load()), /https/, 'mainnet with a plain-http sanctions list is refused');
  {
    const m = withEnv({ ...MAIN, SIGNER_PRICE_TEST_BASE: 'http://127.0.0.1:1/price', SIGNER_TEST_CLOCK: '1' }, () => config.load());
    eq([m.network.name, m.chains.eth.chainId, m.chains.eth.contract, m.priceTestBase, m.testClock, m.host], ['mainnet', 1n, config.USDT_MAINNET, '', false, '127.0.0.1'], 'mainnet: Ethereum chain 1, Tether\'s USDT, no test hooks, a local address by default');
    eq(withEnv({ ...MAIN, RAILWAY_ENVIRONMENT_NAME: 'production' }, () => config.load().host), '::', 'on Railway it listens on the private network (IPv6 and IPv4)');
  }
  throws(() => withEnv({ SIGNER_NETWORK: 'bitcoin' }, () => config.load()), /must be "mainnet", "testnet" or "regtest"/, 'an unknown network name is refused');
  throws(() => withEnv({ SIGNER_API_SECRET: 'short' }, () => config.load()), /SIGNER_API_SECRET/, 'a short API secret is refused');
  throws(() => withEnv({ SIGNER_ETH_RPC_URL: 'https://sepolia.example', SIGNER_USDT_CONTRACT: '0xdac17f958d2ee523a2206206994597c13d831ec7' }, () => config.load()), /mainnet USDT/, 'the mainnet USDT contract is refused on a test network');
  throws(() => withEnv({ SIGNER_NETWORK: 'regtest', SIGNER_ETH_RPC_URL: 'http://127.0.0.1:1/', SIGNER_ETH_CHAIN_ID: '1', SIGNER_USDT_CONTRACT: '0x' + '11'.repeat(20) }, () => config.load()), /never 1/, 'chain id 1 is refused even on regtest');
  throws(() => withEnv({ SIGNER_BTC_API_URL: 'http://evil.example/api' }, () => config.load()), /https/, 'a plain-http remote endpoint is refused');
  eq(withEnv({}, () => config.load().chains.eth), undefined, 'a chain without its endpoint is not offered');
}
// ---- policy: technical and legal checks only (business rules are the website's existing ones) ----
{
  const cfg = { network: config.NETWORKS.regtest, chains: { eth: { decimals: 6 }, btc: { priceTolerancePct: 5 } }, forcedStop: false };
  const list = { problem: () => '', listed: (c, a) => a === '0x' + '66'.repeat(20) };
  const now = Date.parse('2026-10-16T12:00:00Z');
  const to = '0x' + '77'.repeat(20);
  const req = (o = {}) => policy.shape(cfg, { withdrawalId: 'wdr_' + crypto.randomBytes(8).toString('hex'), userRef: 'usr_one', chain: 'eth', to, payoutCents: 1700, amountCents: 2000, ...o });
  const ev = (state, r, extra = {}) => policy.evaluate({ cfg, state, req: r, nowMs: now, ownAddresses: ['0x' + '99'.repeat(20)], sanctions: list, btcPriceCents: 6000000, ...extra });
  const s = { payouts: {}, stopped: null };
  ok(!ev(s, req()).refuse, 'a new address, any amount: signed (the website\'s withdrawal rules decided)');
  ok(!ev(s, req({ payoutCents: 95000, amountCents: 100000 })).refuse, 'no extra amount limit in the signer ($1,000)');
  eq(ev(s, req({ to: '0x' + '66'.repeat(20) })).sanctioned, true, 'a sanctioned address is refused');
  eq(ev(s, req({ to: '0x' + '99'.repeat(20) })).code, 'refused', 'a TokenBlox payout wallet is refused as a destination');
  eq(ev({ ...s, stopped: { at: 'x' } }, req()).code, 'stopped', 'nothing while stopped');
  eq(ev(s, req(), { sanctions: { problem: () => 'stale', listed: () => false } }).code, 'unavailable', 'nothing without a fresh sanctions list');
  s.payouts = { a: { withdrawalId: 'wdr_busy0001', userRef: 'usr_x', chain: 'eth', state: 'signed', createdAt: new Date(now).toISOString() } };
  eq(ev(s, req()).code, 'busy', 'one unresolved payout per chain (each owns its nonce or coins)');
  s.payouts.a.state = 'paid';
  ok(!ev(s, req()).refuse, 'once it is final, the next one goes');
  // Bitcoin: the signer prices the satoshis itself, so a wrong amount is never signed.
  s.payouts = {}; const bto = 'bcrt1q' + 'q'.repeat(38);
  const b = policy.shape(cfg, { withdrawalId: 'wdr_btc0000001', userRef: 'usr_one', chain: 'btc', to: btc.p2wpkhAddress(Buffer.from(secp256k1.getPublicKey(secp256k1.utils.randomPrivateKey(), true)), cfg.network.btc), payoutCents: 1700, amountCents: 2000, sats: 28000 });
  ok(!b.error && !ev(s, b).refuse, '28000 sats at $60,000 = $16.80 for a $17 payout: fine');
  eq(ev(s, { ...b, sats: 30000 }).code, 'refused', '30000 sats ($18.00) for a $17 payout (over 5%): refused');
  eq(ev(s, b, { btcPriceCents: null }).code, 'unavailable', 'no BTC price: nothing');
  ok(policy.shape(cfg, { withdrawalId: 'wdr_x', userRef: 'u', chain: 'eth', to, payoutCents: 1, amountCents: 1 }).error, 'malformed requests are refused');
  ok(policy.shape(cfg, { withdrawalId: 'wdr_btc0000002', userRef: 'usr_one', chain: 'btc', to: bto, payoutCents: 1700, amountCents: 2000, sats: 100 }).error, 'dust payouts are refused');
  ok(policy.shape(cfg, { withdrawalId: 'wdr_eth0000003', userRef: 'usr_one', chain: 'eth', to: 'bcrt1qxyz', payoutCents: 1700, amountCents: 2000 }).error, 'an address of the wrong chain is refused');
}
// ---- sanctions list parsing ----
{
  const p = sanctions.parse('x,"Digital Currency Address - XBT 12QtD5BFwRsdNsAZY76UVE1xyCGNTojH9h; Digital Currency Address - ETH 0x8576aCC5C05D6Ce88f4e49bf65BdF0C62F91353C; Digital Currency Address - USDT 0x7F367cC41522cE07553e823bf3be79A889DEbe1B; Digital Currency Address - XMR 4abc"');
  ok(p.btc.has('12QtD5BFwRsdNsAZY76UVE1xyCGNTojH9h') && p.eth.has('0x8576acc5c05d6ce88f4e49bf65bdf0c62f91353c') && p.eth.has('0x7f367cc41522ce07553e823bf3be79a889debe1b') && p.count === 3, 'OFAC remarks: Bitcoin and Ethereum-format addresses are read');
}
setTimeout(() => { console.log('Payout signer unit checks passed (' + checks + ' checks)'); }, 200);
