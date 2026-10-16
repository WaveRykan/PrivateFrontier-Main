'use strict';
// Ethereum for the payout signer: EIP-1559 (type 2) transactions that call transfer(to, amount) on
// the configured USDT token contract, and the 0 ETH self-transfer that cancels a payout by using
// its nonce. Encoding is RLP; hashes are Keccak-256 (audited @noble/hashes).
const { keccak_256 } = require('@noble/hashes/sha3');
const ecdsa = require('./ecdsa');

const keccak = (b) => Buffer.from(keccak_256(Uint8Array.from(b)));
const TRANSFER = Buffer.from('a9059cbb', 'hex'); // transfer(address,uint256)

function intBytes(n) {
  const v = BigInt(n);
  if (v < 0n) throw new Error('negative integer');
  if (v === 0n) return Buffer.alloc(0);
  let hex = v.toString(16); if (hex.length % 2) hex = '0' + hex;
  return Buffer.from(hex, 'hex');
}
function rlp(item) {
  if (Array.isArray(item)) {
    const body = Buffer.concat(item.map(rlp));
    return Buffer.concat([lengthPrefix(body.length, 0xc0), body]);
  }
  const b = Buffer.isBuffer(item) ? item : intBytes(item);
  if (b.length === 1 && b[0] < 0x80) return b;
  return Buffer.concat([lengthPrefix(b.length, 0x80), b]);
}
function lengthPrefix(len, offset) {
  if (len < 56) return Buffer.from([offset + len]);
  const l = intBytes(len);
  return Buffer.concat([Buffer.from([offset + 55 + l.length]), l]);
}
const addr = (a) => { const s = String(a).toLowerCase(); if (!/^0x[0-9a-f]{40}$/.test(s)) throw new Error('not an Ethereum address'); return Buffer.from(s.slice(2), 'hex'); };
function addressOf(publicKey) { return '0x' + keccak(ecdsa.uncompressed(publicKey).subarray(1)).subarray(12).toString('hex'); }
function checksum(a) {
  const hex = String(a).slice(2).toLowerCase(), h = keccak(Buffer.from(hex)).toString('hex');
  return '0x' + [...hex].map((c, i) => (parseInt(h[i], 16) >= 8 ? c.toUpperCase() : c)).join('');
}
// '' or why the address cannot receive a payout (format, EIP-55 checksum when mixed case, zero).
function addressProblem(a) {
  const s = String(a || '').trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(s)) return 'not an Ethereum address';
  if (/^0x0{40}$/i.test(s)) return 'the zero address';
  const body = s.slice(2);
  if (body !== body.toLowerCase() && body !== body.toUpperCase() && checksum(s) !== s) return 'the address checksum is wrong';
  return '';
}
function transferData(to, units) {
  const amount = BigInt(units);
  if (amount <= 0n || amount >= 2n ** 256n) throw new Error('bad token amount');
  return Buffer.concat([TRANSFER, Buffer.alloc(12), addr(to), Buffer.from(amount.toString(16).padStart(64, '0'), 'hex')]);
}
// The fields of a type-2 transaction, in order.
function fields(t) { return [t.chainId, t.nonce, t.maxPriorityFeePerGas, t.maxFeePerGas, t.gas, t.to ? addr(t.to) : Buffer.alloc(0), t.value || 0n, t.data || Buffer.alloc(0), []]; }
const signingHash = (t) => keccak(Buffer.concat([Buffer.from([0x02]), rlp(fields(t))]));
function encodeSigned(t, { yParity, r, s }) { return Buffer.concat([Buffer.from([0x02]), rlp([...fields(t), yParity, r, s])]); }
const txHash = (raw) => '0x' + keccak(raw).toString('hex');
// Signs with `signDigest(digest)` → { r, s } (low-S, verified) and finds the recovery bit.
async function sign(t, publicKey, signDigest) {
  const digest = signingHash(t);
  const sig = await signDigest(digest);
  const yParity = ecdsa.recoveryBit(digest, sig, publicKey);
  const raw = encodeSigned(t, { yParity, r: sig.r, s: sig.s });
  return { raw: '0x' + raw.toString('hex'), hash: txHash(raw) };
}
// Decodes a signed type-2 transaction (for the signer's own check of what it signed, and tests).
function decodeRlp(buf, pos = 0) {
  const b = buf[pos];
  if (b < 0x80) return [buf.subarray(pos, pos + 1), pos + 1];
  if (b < 0xb8) { const l = b - 0x80; return [buf.subarray(pos + 1, pos + 1 + l), pos + 1 + l]; }
  if (b < 0xc0) { const ll = b - 0xb7, l = Number(BigInt('0x' + buf.subarray(pos + 1, pos + 1 + ll).toString('hex'))); return [buf.subarray(pos + 1 + ll, pos + 1 + ll + l), pos + 1 + ll + l]; }
  let l, start;
  if (b < 0xf8) { l = b - 0xc0; start = pos + 1; } else { const ll = b - 0xf7; l = Number(BigInt('0x' + buf.subarray(pos + 1, pos + 1 + ll).toString('hex'))); start = pos + 1 + ll; }
  const out = []; let p = start;
  while (p < start + l) { const [item, next] = decodeRlp(buf, p); out.push(item); p = next; }
  return [out, start + l];
}
function decodeSigned(rawHex) {
  const raw = Buffer.from(String(rawHex).replace(/^0x/, ''), 'hex');
  if (raw[0] !== 0x02) throw new Error('not a type-2 transaction');
  const [list] = decodeRlp(raw, 1);
  const big = (b) => (b.length ? BigInt('0x' + b.toString('hex')) : 0n);
  const t = { chainId: big(list[0]), nonce: big(list[1]), maxPriorityFeePerGas: big(list[2]), maxFeePerGas: big(list[3]), gas: big(list[4]), to: list[5].length ? '0x' + list[5].toString('hex') : null, value: big(list[6]), data: list[7] };
  const sig = { yParity: Number(big(list[9])), r: big(list[10]), s: big(list[11]) };
  const digest = signingHash(t);
  const from = addressOf(Buffer.from(new ecdsa.secp256k1.Signature(sig.r, sig.s).addRecoveryBit(sig.yParity).recoverPublicKey(digest).toRawBytes(true)));
  return { ...t, ...sig, from, hash: txHash(raw) };
}

module.exports = { keccak, rlp, addressOf, checksum, addressProblem, transferData, signingHash, encodeSigned, txHash, sign, decodeSigned, TRANSFER };
