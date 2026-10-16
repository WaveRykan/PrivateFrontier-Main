'use strict';
// Bitcoin for the payout signer: addresses of the configured network, and transactions that spend
// the payout wallet's native SegWit (P2WPKH) coins.
//
// Why P2WPKH: managed keys (AWS KMS, and every cloud HSM) sign ECDSA over secp256k1 only. Taproot
// (bc1p…) needs BIP 340 Schnorr signatures, which they cannot make. A P2WPKH wallet (bc1q… / tb1q…)
// is native SegWit: cheap, and its signature digest (BIP 143) commits to each input's amount, so a
// wrong amount can never be signed into a valid transaction. Players may still be paid at any
// standard address type (P2PKH, P2SH, P2WPKH, P2WSH, P2TR).
//
// Every payout transaction: inputs only from the payout wallet, one output to the player, change
// (if any) back to the payout wallet, version 2, locktime 0, every input opted in to replacement
// (RBF, sequence 0xfffffffd) so a stuck payout can be fee-bumped or cancelled with the SAME coins.
const crypto = require('crypto');
const { ripemd160 } = require('@noble/hashes/legacy');

const sha256 = (b) => crypto.createHash('sha256').update(b).digest();
const hash256 = (b) => sha256(sha256(b));
const hash160 = (b) => Buffer.from(ripemd160(sha256(b)));
const RBF_SEQUENCE = 0xfffffffd;
const DUST = 546; // never create an output below this (the most conservative standard dust limit)

// ---------------- addresses ----------------
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58check(s) {
  let n = 0n;
  for (const c of s) { const i = B58.indexOf(c); if (i < 0) return null; n = n * 58n + BigInt(i); }
  let hex = n.toString(16); if (hex.length % 2) hex = '0' + hex;
  const raw = Buffer.concat([Buffer.alloc(s.match(/^1*/)[0].length), n ? Buffer.from(hex, 'hex') : Buffer.alloc(0)]);
  if (raw.length !== 25 || !hash256(raw.subarray(0, 21)).subarray(0, 4).equals(raw.subarray(21))) return null;
  return raw.subarray(0, 21);
}
const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
function polymod(values) {
  let chk = 1;
  for (const v of values) { const b = chk >>> 25; chk = ((chk & 0x1ffffff) << 5) ^ v; for (let i = 0; i < 5; i++) if ((b >>> i) & 1) chk ^= GEN[i]; }
  return chk >>> 0;
}
const hrpExpand = (hrp) => [...hrp].map((c) => c.charCodeAt(0) >> 5).concat([0], [...hrp].map((c) => c.charCodeAt(0) & 31));
function convertBits(data, from, to, pad) {
  let acc = 0, bits = 0; const out = [], max = (1 << to) - 1;
  for (const v of data) { acc = (acc << from) | v; bits += from; while (bits >= to) { bits -= to; out.push((acc >> bits) & max); } }
  if (pad) { if (bits) out.push((acc << (to - bits)) & max); } else if (bits >= from || ((acc << (to - bits)) & max)) return null;
  return out;
}
const BECH32 = 1, BECH32M = 0x2bc830a3;
function segwitEncode(hrp, version, program) {
  const data = [version, ...convertBits([...program], 8, 5, true)];
  const mod = polymod(hrpExpand(hrp).concat(data, [0, 0, 0, 0, 0, 0])) ^ (version === 0 ? BECH32 : BECH32M);
  const check = [0, 1, 2, 3, 4, 5].map((i) => (mod >>> (5 * (5 - i))) & 31);
  return hrp + '1' + data.concat(check).map((d) => CHARSET[d]).join('');
}
function segwitDecode(addr, hrp) {
  if (addr !== addr.toLowerCase() && addr !== addr.toUpperCase()) return null;
  const s = addr.toLowerCase(), pos = s.lastIndexOf('1');
  if (pos < 1 || s.slice(0, pos) !== hrp || s.length > 90) return null;
  const data = [...s.slice(pos + 1)].map((c) => CHARSET.indexOf(c));
  if (data.length < 7 || data.some((d) => d < 0)) return null;
  const check = polymod(hrpExpand(hrp).concat(data));
  const version = data[0], program = convertBits(data.slice(1, -6), 5, 8, false);
  if (!program) return null;
  if (version === 0 && check === BECH32 && (program.length === 20 || program.length === 32)) return { version, program: Buffer.from(program) };
  if (version === 1 && check === BECH32M && program.length === 32) return { version, program: Buffer.from(program) };
  return null;
}
// { type, script, address } for an address of `net` (config.NETWORKS[x].btc); throws with a reason.
function decodeAddress(address, net) {
  const a = String(address || '').trim();
  if (/^[a-z]+1/i.test(a)) {
    const d = segwitDecode(a, net.hrp);
    if (!d) throw new Error('not a valid ' + net.hrp + '1… address for this network');
    const type = d.version === 1 ? 'p2tr' : d.program.length === 20 ? 'p2wpkh' : 'p2wsh';
    return { type, script: Buffer.concat([Buffer.from([d.version === 0 ? 0x00 : 0x51, d.program.length]), d.program]), address: a.toLowerCase() };
  }
  const raw = base58check(a);
  if (!raw) throw new Error('not a valid address (checksum)');
  if (raw[0] === net.p2pkh) return { type: 'p2pkh', script: Buffer.concat([Buffer.from([0x76, 0xa9, 0x14]), raw.subarray(1), Buffer.from([0x88, 0xac])]), address: a };
  if (raw[0] === net.p2sh) return { type: 'p2sh', script: Buffer.concat([Buffer.from([0xa9, 0x14]), raw.subarray(1), Buffer.from([0x87])]), address: a };
  throw new Error('an address of another network');
}
function p2wpkhAddress(publicKey, net) { return segwitEncode(net.hrp, 0, hash160(publicKey)); }
function p2wpkhScript(publicKey) { return Buffer.concat([Buffer.from([0x00, 0x14]), hash160(publicKey)]); }

// ---------------- transactions ----------------
function varint(n) {
  if (n < 0xfd) return Buffer.from([n]);
  if (n <= 0xffff) { const b = Buffer.alloc(3); b[0] = 0xfd; b.writeUInt16LE(n, 1); return b; }
  const b = Buffer.alloc(5); b[0] = 0xfe; b.writeUInt32LE(n, 1); return b;
}
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
const outpoint = (i) => Buffer.concat([Buffer.from(i.txid, 'hex').reverse(), u32(i.vout)]);
function serialize(tx, withWitness = true) {
  const parts = [u32(tx.version)];
  const segwit = withWitness && tx.witnesses && tx.witnesses.some((w) => w && w.length);
  if (segwit) parts.push(Buffer.from([0x00, 0x01]));
  parts.push(varint(tx.inputs.length));
  for (const i of tx.inputs) parts.push(outpoint(i), varint(0), u32(i.sequence));
  parts.push(varint(tx.outputs.length));
  for (const o of tx.outputs) parts.push(u64(o.value), varint(o.script.length), o.script);
  if (segwit) for (const w of tx.witnesses) { parts.push(varint(w.length)); for (const item of w) parts.push(varint(item.length), item); }
  parts.push(u32(tx.locktime));
  return Buffer.concat(parts);
}
const txid = (tx) => hash256(serialize(tx, false)).reverse().toString('hex');
function vsize(tx) { const base = serialize(tx, false).length, total = serialize(tx, true).length; return Math.ceil((base * 3 + total) / 4); }
// BIP 143 signature digest of input `index` (P2WPKH, SIGHASH_ALL).
function sighash(tx, index, publicKey) {
  const prevouts = hash256(Buffer.concat(tx.inputs.map(outpoint)));
  const sequences = hash256(Buffer.concat(tx.inputs.map((i) => u32(i.sequence))));
  const outputs = hash256(Buffer.concat(tx.outputs.map((o) => Buffer.concat([u64(o.value), varint(o.script.length), o.script]))));
  const inp = tx.inputs[index];
  const scriptCode = Buffer.concat([Buffer.from([0x19, 0x76, 0xa9, 0x14]), hash160(publicKey), Buffer.from([0x88, 0xac])]);
  return hash256(Buffer.concat([u32(tx.version), prevouts, sequences, outpoint(inp), scriptCode, u64(inp.value), u32(inp.sequence), outputs, u32(tx.locktime), u32(1)]));
}
// Weight estimate before signing, with worst-case 72-byte signatures (so the fee rate is never
// lower than planned): 10.5 vB of overhead, 68 vB per P2WPKH input, 9 + script bytes per output.
function estimateVsize(nInputs, outputScripts) {
  const weight = 42 + nInputs * 272 + outputScripts.reduce((s, sc) => s + (9 + sc.length) * 4, 0);
  return Math.ceil(weight / 4);
}
// Signs every input (all are the payout wallet's P2WPKH coins). `signDigest(digest)` returns
// { r, s } (low-S, verified); the witness is [DER || SIGHASH_ALL, compressed public key].
async function signAll(tx, publicKey, signDigest, derEncode) {
  const witnesses = [];
  for (let i = 0; i < tx.inputs.length; i++) {
    const sig = await signDigest(sighash(tx, i, publicKey));
    witnesses.push([Buffer.concat([derEncode(sig), Buffer.from([0x01])]), Buffer.from(publicKey)]);
  }
  return { ...tx, witnesses };
}

module.exports = { sha256, hash256, hash160, RBF_SEQUENCE, DUST, decodeAddress, segwitEncode, segwitDecode, p2wpkhAddress, p2wpkhScript, serialize, txid, vsize, sighash, estimateVsize, signAll, varint };
