'use strict';
// The payout signer's pieces on their own, against published test vectors where they exist:
// BIP 143 (SegWit signature digest), BIP 173 / 350 (addresses), AWS Signature V4 ("get-vanilla"),
// RFC 6238 (approval codes); plus Ethereum signing round trips, low-S folding of KMS-style
// signatures, the configuration refusals (mainnet, limits above the testing ceilings) and the
// policy rules. No network.
const assert = require('node:assert/strict');
const crypto = require('crypto');
const btc = require('../src/btc');
const eth = require('../src/eth');
const ecdsa = require('../src/ecdsa');
const totp = require('../src/totp');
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
// ---- SigV4 (AWS published vector) and approval codes (RFC 6238) ----
eq(sigv4.sign({ method: 'GET', url: 'https://example.amazonaws.com/', region: 'us-east-1', service: 'service', accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY', now: new Date('2015-08-30T12:36:00Z') }).signature, '5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31', 'AWS SigV4 get-vanilla vector');
eq([totp.hotp(Buffer.from('12345678901234567890'), 1, 8), totp.hotp(Buffer.from('12345678901234567890'), 37037036, 8)], ['94287082', '07081804'], 'RFC 6238 vectors');
{
  const s = totp.newSecret(), now = Date.now(), code = totp.hotp(totp.base32Decode(s), Math.floor(now / 30000));
  ok(totp.verify(s, code, now, 1) !== null && totp.verify(s, code, now + 120000, 1) === null && totp.verify(s, '000000', now) === null, 'approval codes expire and wrong codes fail');
  eq(s.length, 32, 'new approval secrets hold 160 bits (32 base32 characters)');
}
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
  const base = { SIGNER_NETWORK: 'testnet', SIGNER_API_SECRET: 'k'.repeat(40), SIGNER_OWNER_TOTP_SECRET: totp.newSecret(), SIGNER_KEY_BACKEND: 'local-test', SIGNER_BTC_API_URL: 'https://mempool.space/testnet/api' };
  const withEnv = (over, fn) => { const keep = { ...process.env }; for (const k of Object.keys(process.env)) if (k.startsWith('SIGNER_')) delete process.env[k]; Object.assign(process.env, base, over); try { return fn(); } finally { for (const k of Object.keys(process.env)) if (!(k in keep)) delete process.env[k]; Object.assign(process.env, keep); } };
  eq(withEnv({}, () => config.load().limits), { autoTxCents: 2500, maxTxCents: 5000, userDayCents: 5000, siteDayCents: 10000, walletMaxCents: 25000, addressAgeMs: 86400000 }, 'default limits are the owner\'s testing-phase limits');
  throws(() => withEnv({ SIGNER_NETWORK: 'mainnet' }, () => config.load()), /Mainnet is refused/, 'mainnet is refused by this build');
  throws(() => withEnv({ SIGNER_NETWORK: 'bitcoin' }, () => config.load()), /Mainnet is refused/, 'mainnet under another name is refused');
  throws(() => withEnv({ SIGNER_MAX_TX_CENTS: '5001' }, () => config.load()), /ceiling/, 'a hard limit above $50 is refused');
  throws(() => withEnv({ SIGNER_SITE_DAY_CENTS: '20000' }, () => config.load()), /ceiling/, 'a site-wide limit above $100 is refused');
  throws(() => withEnv({ SIGNER_AUTO_TX_CENTS: '2600' }, () => config.load()), /ceiling/, 'an automatic limit above $25 is refused');
  eq(withEnv({ SIGNER_ADDRESS_AGE_HOURS: '2' }, () => config.load().limits.addressAgeMs), 86400000, 'the address age can never drop below 24 hours');
  eq(withEnv({ SIGNER_AUTO_TX_CENTS: '1000' }, () => config.load().limits.autoTxCents), 1000, 'limits can be lowered');
  throws(() => withEnv({ SIGNER_API_SECRET: 'short' }, () => config.load()), /SIGNER_API_SECRET/, 'a short API secret is refused');
  throws(() => withEnv({ SIGNER_OWNER_TOTP_SECRET: 'JBSWY3DPEHPK3PXP' }, () => config.load()), /TOTP/, 'a short approval secret is refused');
  throws(() => withEnv({ SIGNER_ETH_RPC_URL: 'https://sepolia.example', SIGNER_USDT_CONTRACT: '0xdac17f958d2ee523a2206206994597c13d831ec7' }, () => config.load()), /mainnet USDT/, 'the mainnet USDT contract is refused');
  throws(() => withEnv({ SIGNER_NETWORK: 'regtest', SIGNER_ETH_RPC_URL: 'http://127.0.0.1:1/', SIGNER_ETH_CHAIN_ID: '1', SIGNER_USDT_CONTRACT: '0x' + '11'.repeat(20) }, () => config.load()), /never 1/, 'chain id 1 is refused even on regtest');
  throws(() => withEnv({ SIGNER_BTC_API_URL: 'http://evil.example/api' }, () => config.load()), /https/, 'a plain-http remote endpoint is refused');
  eq(withEnv({}, () => config.load().chains.eth), undefined, 'a chain without its endpoint is not offered');
}
// ---- policy ----
{
  const cfg = { network: config.NETWORKS.regtest, chains: { eth: { decimals: 6 }, btc: { priceTolerancePct: 5 } }, limits: { autoTxCents: 2500, maxTxCents: 5000, userDayCents: 5000, siteDayCents: 10000, addressAgeMs: 86400000 }, forcedStop: false };
  const list = { problem: () => '', listed: (c, a) => a === '0x' + '66'.repeat(20) };
  const now = Date.parse('2026-10-16T12:00:00Z');
  const fresh = () => ({ payouts: {}, addresses: {}, paidAddresses: {}, stopped: null });
  const to = '0x' + '77'.repeat(20);
  const req = (o = {}) => policy.shape(cfg, { withdrawalId: 'wdr_' + crypto.randomBytes(8).toString('hex'), userRef: 'usr_one', chain: 'eth', to, payoutCents: 1700, amountCents: 2000, ...o });
  const ev = (state, r, extra = {}) => policy.evaluate({ cfg, state, req: r, nowMs: now, ownAddresses: ['0x' + '99'.repeat(20)], sanctions: list, btcPriceCents: 6000000, ...extra });
  const s = fresh();
  eq(ev(s, req()).needsApproval, ['the signer has no record of this address for this player', 'first payout to this address'], 'an unknown address needs the owner');
  s.addresses['eth:' + to] = { users: { usr_one: new Date(now - 25 * 3600000).toISOString() } };
  s.paidAddresses['eth:usr_one:' + to] = 'x';
  eq(ev(s, req()).needsApproval, [], 'a 25-hour-old address paid before: automatic');
  s.addresses['eth:' + to].users.usr_one = new Date(now - 23 * 3600000).toISOString();
  eq(ev(s, req()).needsApproval, ['the address was registered less than 24 hours ago'], 'a 23-hour-old address needs the owner');
  s.addresses['eth:' + to].users.usr_one = new Date(now - 25 * 3600000).toISOString();
  eq(ev(s, req({ payoutCents: 2400, amountCents: 2600 })).needsApproval, ['above the automatic limit of 2500 cents'], 'a $26 withdrawal needs the owner');
  eq(ev(s, req({ payoutCents: 2500, amountCents: 2500 })).needsApproval, [], '$25 exactly: automatic');
  eq(ev(s, req({ payoutCents: 4800, amountCents: 5100 })).code, 'refused', 'above $50: refused even for the owner');
  eq(ev(s, req({ to: '0x' + '66'.repeat(20) })).sanctioned, true, 'a sanctioned address is refused');
  eq(ev(s, req({ to: '0x' + '99'.repeat(20) })).code, 'refused', 'a TokenBlox payout wallet is refused as a destination');
  eq(ev({ ...s, stopped: { at: 'x' } }, req()).code, 'stopped', 'nothing while stopped');
  eq(ev(s, req(), { sanctions: { problem: () => 'stale', listed: () => false } }).code, 'unavailable', 'nothing without a fresh sanctions list');
  s.addresses['eth:' + to].users.usr_two = new Date(now - 48 * 3600000).toISOString();
  ok(ev(s, req()).needsApproval.includes('the address is registered for more than one player'), 'an address shared by two players needs the owner');
  delete s.addresses['eth:' + to].users.usr_two;
  // 24-hour totals count everything not proven void.
  const mk = (id, user, cents, state, hoursAgo, chain = 'eth') => ({ withdrawalId: id, userRef: user, chain, amountCents: cents, valueCents: cents, state, createdAt: new Date(now - hoursAgo * 3600000).toISOString() });
  s.payouts = { a: mk('wdr_aaaaaaaa', 'usr_one', 3000, 'paid', 2) };
  eq(ev(s, req({ payoutCents: 1800, amountCents: 2000 })).needsApproval, [], '$30 + $20 = $50 for the player: allowed');
  eq(ev(s, req({ payoutCents: 1800, amountCents: 2100 })).code, 'limit', '$30 + $21: over the player\'s $50 a day');
  s.payouts.a.createdAt = new Date(now - 25 * 3600000).toISOString();
  eq(ev(s, req({ payoutCents: 1800, amountCents: 2100 })).needsApproval, [], 'a day later the player\'s total starts again');
  s.payouts = { a: mk('wdr_a1', 'usr_x', 5000, 'paid', 1), b: mk('wdr_b1', 'usr_y', 4500, 'paid', 1, 'btc'), c: mk('wdr_c1', 'usr_z', 5000, 'voided', 1) };
  eq(ev(s, req({ payoutCents: 400, amountCents: 600 })).code, 'limit', 'site-wide: $50 + $45 + $6 is over $100 (the void one does not count)');
  eq(ev(s, req({ payoutCents: 400, amountCents: 500 })).needsApproval, [], 'site-wide: $50 + $45 + $5 = $100 is allowed');
  s.payouts = { a: mk('wdr_busy0001', 'usr_x', 1000, 'signed', 1) };
  eq(ev(s, req()).code, 'busy', 'one unresolved payout per chain');
  // Bitcoin: the signer prices the satoshis itself.
  s.payouts = {}; const bto = 'bcrt1q' + 'q'.repeat(38);
  const b = policy.shape(cfg, { withdrawalId: 'wdr_btc0000001', userRef: 'usr_one', chain: 'btc', to: btc.p2wpkhAddress(Buffer.from(secp256k1.getPublicKey(secp256k1.utils.randomPrivateKey(), true)), cfg.network.btc), payoutCents: 1700, amountCents: 2000, sats: 28000 });
  ok(!b.error && !ev(s, b).refuse, '28000 sats at $60,000 = $16.80 for a $17 payout: fine');
  eq(ev(s, { ...b, sats: 30000 }).code, 'refused', '30000 sats ($18.00) for a $17 payout (over 5%): refused');
  eq(ev(s, b, { btcPriceCents: null }).code, 'unavailable', 'no BTC price: nothing');
  ok(policy.shape(cfg, { withdrawalId: 'wdr_x', userRef: 'u', chain: 'eth', to, payoutCents: 1, amountCents: 1 }).error, 'malformed requests are refused');
  ok(policy.shape(cfg, { withdrawalId: 'wdr_btc0000002', userRef: 'usr_one', chain: 'btc', to: bto, payoutCents: 1700, amountCents: 2000, sats: 100 }).error, 'dust payouts are refused');
}
// ---- sanctions list parsing ----
{
  const p = sanctions.parse('x,"Digital Currency Address - XBT 12QtD5BFwRsdNsAZY76UVE1xyCGNTojH9h; Digital Currency Address - ETH 0x8576aCC5C05D6Ce88f4e49bf65BdF0C62F91353C; Digital Currency Address - USDT 0x7F367cC41522cE07553e823bf3be79A889DEbe1B; Digital Currency Address - XMR 4abc"');
  ok(p.btc.has('12QtD5BFwRsdNsAZY76UVE1xyCGNTojH9h') && p.eth.has('0x8576acc5c05d6ce88f4e49bf65bdf0c62f91353c') && p.eth.has('0x7f367cc41522ce07553e823bf3be79a889debe1b') && p.count === 3, 'OFAC remarks: Bitcoin and Ethereum-format addresses are read');
}
setTimeout(() => { console.log('Payout signer unit checks passed (' + checks + ' checks)'); }, 200);
