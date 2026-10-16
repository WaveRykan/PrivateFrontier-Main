'use strict';
// Where the two payout keys live. Each backend offers publicKey(role) and sign(role, digest32) for
// role "eth" (the USDT wallet) and "btc" (the Bitcoin wallet). Neither ever returns a private key.
//
//  aws-kms     Managed, non-exportable keys (recommended for real payouts). Each wallet is an AWS
//              KMS asymmetric key of spec ECC_SECG_P256K1 (secp256k1), usage SIGN_VERIFY, created
//              and kept inside AWS's HSMs; the key material can never be read out. The signer sends
//              only a 32-byte digest (MessageType DIGEST, ECDSA_SHA_256) and receives a DER
//              signature. Its IAM credentials should allow kms:Sign and kms:GetPublicKey on these two
//              key ARNs and nothing else; CloudTrail records every signature.
//  local-test  Throw-away keys made at random on first start and kept in SIGNER_DATA_DIR/test-keys.json
//              (mode 0600). Test networks only (refused on mainnet here and in config.js). Never put real
//              funds on these addresses.
//
// Every signature from either backend is verified against the wallet's public key before use, so a
// wrong key or a broken answer stops the payout instead of producing an unusable transaction.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const ecdsa = require('./ecdsa');
const sigv4 = require('./sigv4');

const ROLES = ['eth', 'btc'];

class LocalTestKeys {
  constructor(cfg) {
    if (!['testnet', 'regtest'].includes(cfg.network.name)) throw new Error('local-test keys are for test networks only.');
    const file = path.join(cfg.dataDir, 'test-keys.json');
    let keys;
    if (fs.existsSync(file)) keys = JSON.parse(fs.readFileSync(file, 'utf8'));
    else {
      keys = { note: 'THROW-AWAY TEST KEYS. Test networks only. Never fund these addresses with real coins.', eth: Buffer.from(ecdsa.secp256k1.utils.randomPrivateKey()).toString('hex'), btc: Buffer.from(ecdsa.secp256k1.utils.randomPrivateKey()).toString('hex') };
      fs.writeFileSync(file, JSON.stringify(keys), { mode: 0o600, flag: 'wx' });
    }
    this.priv = Object.fromEntries(ROLES.map((r) => [r, Uint8Array.from(Buffer.from(keys[r], 'hex'))]));
  }
  async publicKey(role) { return Buffer.from(ecdsa.secp256k1.getPublicKey(this.priv[role], true)); }
  async sign(role, digest) {
    const sig = ecdsa.secp256k1.sign(Uint8Array.from(digest), this.priv[role], { lowS: true });
    const out = { r: sig.r, s: sig.s };
    if (!ecdsa.verify(digest, out, await this.publicKey(role))) throw new Error('signature self-check failed');
    return out;
  }
}

class AwsKmsKeys {
  constructor(cfg) {
    const k = cfg.kms;
    if (!k.region || !k.ethKeyId && !k.btcKeyId) throw new Error('aws-kms needs AWS_REGION and SIGNER_KMS_ETH_KEY_ID / SIGNER_KMS_BTC_KEY_ID.');
    if (!process.env.AWS_ACCESS_KEY_ID || !process.env.AWS_SECRET_ACCESS_KEY) throw new Error('aws-kms needs AWS credentials (AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY) limited to kms:Sign and kms:GetPublicKey.');
    // A local stand-in endpoint is only for tests on a test network.
    if (k.endpoint && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/.test(k.endpoint)) throw new Error('SIGNER_KMS_ENDPOINT may only point at a local test stand-in.');
    this.endpoint = k.endpoint || 'https://kms.' + k.region + '.amazonaws.com/';
    this.region = k.region;
    this.keyIds = { eth: k.ethKeyId, btc: k.btcKeyId };
    this.cache = {};
  }
  async call(target, payload) {
    const body = JSON.stringify(payload);
    const { headers } = sigv4.sign({ method: 'POST', url: this.endpoint, region: this.region, service: 'kms', headers: { 'content-type': 'application/x-amz-json-1.1', 'x-amz-target': 'TrentService.' + target }, body, accessKeyId: process.env.AWS_ACCESS_KEY_ID, secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY, sessionToken: process.env.AWS_SESSION_TOKEN || '' });
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 10000);
    try {
      const res = await fetch(this.endpoint, { method: 'POST', headers, body, signal: ctl.signal });
      const text = await res.text();
      if (!res.ok) throw new Error('KMS ' + target + ' answered HTTP ' + res.status + ' (' + String((() => { try { return JSON.parse(text).__type; } catch { return ''; } })()).slice(0, 80) + ')');
      return JSON.parse(text);
    } catch (e) { throw new Error(e.name === 'AbortError' ? 'KMS did not answer within 10 seconds' : String(e.message || e).slice(0, 200)); } finally { clearTimeout(timer); }
  }
  async publicKey(role) {
    if (this.cache[role]) return this.cache[role];
    if (!this.keyIds[role]) throw new Error('No KMS key is set for ' + role + '.');
    const r = await this.call('GetPublicKey', { KeyId: this.keyIds[role] });
    if (r.KeySpec !== 'ECC_SECG_P256K1' || r.KeyUsage !== 'SIGN_VERIFY') throw new Error('The KMS key for ' + role + ' is not a secp256k1 signing key.');
    const spki = Buffer.from(String(r.PublicKey || ''), 'base64');
    // SubjectPublicKeyInfo of an EC key on secp256k1 (OID 1.3.132.0.10): the point is the last 65 bytes.
    if (!spki.includes(Buffer.from('06052b8104000a', 'hex')) || spki.length < 65 || spki[spki.length - 65] !== 0x04) throw new Error('The KMS public key for ' + role + ' is not a secp256k1 point.');
    this.cache[role] = ecdsa.compress(spki.subarray(spki.length - 65));
    return this.cache[role];
  }
  async sign(role, digest) {
    const r = await this.call('Sign', { KeyId: this.keyIds[role], Message: Buffer.from(digest).toString('base64'), MessageType: 'DIGEST', SigningAlgorithm: 'ECDSA_SHA_256' });
    const sig = ecdsa.fromDer(Buffer.from(String(r.Signature || ''), 'base64'));
    if (!ecdsa.verify(digest, sig, await this.publicKey(role))) throw new Error('signature self-check failed (the KMS answer does not match the payout key)');
    return sig;
  }
}

function open(cfg) { return cfg.backend === 'aws-kms' ? new AwsKmsKeys(cfg) : new LocalTestKeys(cfg); }

module.exports = { open, LocalTestKeys, AwsKmsKeys, ROLES, randomId: () => crypto.randomBytes(8).toString('hex') };
