'use strict';
// secp256k1 helpers (audited @noble/curves). Signatures are always "low-S" (BIP 62/146 for Bitcoin,
// EIP-2 for Ethereum); a managed key (AWS KMS) may return a high S, which is folded here. Every
// signature is checked against the key's public key before it is used.
const { secp256k1 } = require('@noble/curves/secp256k1');

const N = secp256k1.CURVE.n;
const toBytes = (x) => (x instanceof Uint8Array ? x : Uint8Array.from(Buffer.from(String(x).replace(/^0x/, ''), 'hex')));

// { r, s } from a DER signature, with S folded to the low half.
function fromDer(der) {
  const sig = secp256k1.Signature.fromDER(toBytes(der));
  const s = sig.s > N / 2n ? N - sig.s : sig.s;
  return { r: sig.r, s };
}
function verify(digest, { r, s }, publicKey) {
  if (s > N / 2n) return false;
  try { return secp256k1.verify(new secp256k1.Signature(r, s).toCompactRawBytes(), toBytes(digest), toBytes(publicKey), { lowS: true }); } catch { return false; }
}
// The recovery bit (Ethereum's yParity) for a signature of `digest` by `publicKey`.
function recoveryBit(digest, { r, s }, publicKey) {
  const want = Buffer.from(secp256k1.ProjectivePoint.fromHex(toBytes(publicKey)).toRawBytes(true)).toString('hex');
  for (const bit of [0, 1]) {
    try {
      const got = new secp256k1.Signature(r, s).addRecoveryBit(bit).recoverPublicKey(toBytes(digest)).toRawBytes(true);
      if (Buffer.from(got).toString('hex') === want) return bit;
    } catch {}
  }
  throw new Error('the signature does not match the payout key');
}
function derEncode({ r, s }) { return Buffer.from(new secp256k1.Signature(r, s).toDERRawBytes()); }
function compress(publicKey) { return Buffer.from(secp256k1.ProjectivePoint.fromHex(toBytes(publicKey)).toRawBytes(true)); }
function uncompressed(publicKey) { return Buffer.from(secp256k1.ProjectivePoint.fromHex(toBytes(publicKey)).toRawBytes(false)); }

module.exports = { N, fromDer, verify, recoveryBit, derEncode, compress, uncompressed, secp256k1 };
