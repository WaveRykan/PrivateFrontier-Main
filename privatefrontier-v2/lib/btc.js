// Bitcoin addresses and amounts for manual BTC payouts (lib/btcPayout.js).
//
// Only Bitcoin mainnet addresses are accepted, each checked with its own checksum:
//   1…  P2PKH and 3… P2SH (Base58Check, version 0x00 / 0x05),
//   bc1q… SegWit v0 (bech32, BIP 173: 20- or 32-byte program),
//   bc1p… Taproot, SegWit v1 (bech32m, BIP 350: 32-byte program).
// Testnet (tb1…, m…, n…, 2…), other networks, mixed-case bech32 and future witness versions are
// refused: money sent to an address the payout wallet cannot pay correctly is lost.
// Amounts are whole satoshis (1 BTC = 100,000,000 sats); dollars are converted with integers only.
const crypto = require('crypto');

const sha256 = (b) => crypto.createHash('sha256').update(b).digest();
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58Decode(s) {
  let n = 0n;
  for (const c of s) { const i = B58.indexOf(c); if (i < 0) return null; n = n * 58n + BigInt(i); }
  let hex = n.toString(16); if (hex.length % 2) hex = '0' + hex;
  const lead = s.match(/^1*/)[0].length;
  return Buffer.concat([Buffer.alloc(lead), n ? Buffer.from(hex, 'hex') : Buffer.alloc(0)]);
}
// Networks. Only mainnet is used for real payouts; testnet and regtest exist for the automatic
// payout prototype (lib/autoPayout.js, test networks and sandbox money only).
const NETS = {
  mainnet: { hrp: 'bc', p2pkh: 0x00, p2sh: 0x05, name: 'Bitcoin mainnet' },
  testnet: { hrp: 'tb', p2pkh: 0x6f, p2sh: 0xc4, name: 'Bitcoin testnet' },
  regtest: { hrp: 'bcrt', p2pkh: 0x6f, p2sh: 0xc4, name: 'Bitcoin regtest' }
};
function base58Problem(a, net = NETS.mainnet) {
  const raw = base58Decode(a);
  if (!raw || raw.length !== 25) return 'not a valid Bitcoin address';
  const body = raw.subarray(0, 21), sum = raw.subarray(21);
  if (!sha256(sha256(body)).subarray(0, 4).equals(sum)) return 'the address checksum is wrong (a typo?)';
  if (![net.p2pkh, net.p2sh].includes(raw[0])) return 'this is not a ' + net.name + ' address';
  return '';
}

const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
function polymod(values) {
  let chk = 1;
  for (const v of values) { const b = chk >>> 25; chk = ((chk & 0x1ffffff) << 5) ^ v; for (let i = 0; i < 5; i++) if ((b >>> i) & 1) chk ^= GEN[i]; }
  return chk >>> 0;
}
const hrpExpand = (hrp) => [...hrp].map((c) => c.charCodeAt(0) >> 5).concat([0], [...hrp].map((c) => c.charCodeAt(0) & 31));
function convertBits(data, from, to) {
  let acc = 0, bits = 0; const out = [], max = (1 << to) - 1;
  for (const v of data) { acc = (acc << from) | v; bits += from; while (bits >= to) { bits -= to; out.push((acc >> bits) & max); } }
  if (bits >= from || ((acc << (to - bits)) & max)) return null;
  return out;
}
const BECH32 = 1, BECH32M = 0x2bc830a3;
function segwitProblem(a, net = NETS.mainnet) {
  if (a !== a.toLowerCase() && a !== a.toUpperCase()) return 'mixes capital and small letters';
  const s = a.toLowerCase(), pos = s.lastIndexOf('1');
  if (s.slice(0, pos) !== net.hrp) return 'this is not a ' + net.name + ' address';
  if (s.length < 14 || s.length > 90) return 'not a valid Bitcoin address';
  const data = [...s.slice(pos + 1)].map((c) => CHARSET.indexOf(c));
  if (data.some((d) => d < 0) || data.length < 7) return 'not a valid Bitcoin address';
  const check = polymod(hrpExpand(net.hrp).concat(data));
  const version = data[0], program = convertBits(data.slice(1, -6), 5, 8);
  if (!program) return 'not a valid Bitcoin address';
  if (version === 0) {
    if (check !== BECH32) return 'the address checksum is wrong (a typo?)';
    if (program.length !== 20 && program.length !== 32) return 'not a valid Bitcoin address';
    return '';
  }
  if (version === 1) {
    if (check !== BECH32M) return 'the address checksum is wrong (a typo?)';
    if (program.length !== 32) return 'not a valid Bitcoin address';
    return '';
  }
  return 'this kind of Bitcoin address is not supported yet; use an address starting with bc1q, bc1p, 1 or 3';
}
// '' for a valid Bitcoin mainnet address, otherwise the reason (for the player). `network` other
// than mainnet is only passed by the automatic payout prototype on a test network.
function addressProblem(address, network = 'mainnet') {
  const a = String(address || '').trim();
  if (!a) return 'Enter a Bitcoin address.';
  if (network !== 'mainnet') {
    const net = NETS[network];
    if (!net) return 'Bitcoin payouts are not set up for this network.';
    if (/^bc1/i.test(a) || /^[13][1-9A-HJ-NP-Za-km-z]{24,34}$/.test(a)) return 'That is a Bitcoin mainnet address. This test setup pays test coins only: use a ' + net.name + ' address.';
    const bech = new RegExp('^' + net.hrp + '1', 'i');
    const why = bech.test(a) ? segwitProblem(a, net) : /^[mn2][1-9A-HJ-NP-Za-km-z]{24,34}$/.test(a) ? base58Problem(a, net) : 'not a ' + net.name + ' address';
    return why ? 'That Bitcoin address cannot be used: ' + why + '.' : '';
  }
  if (/^(tb1|bcrt1|[mn2])/i.test(a) && !/^bc1/i.test(a)) return 'That is a Bitcoin testnet address. Use a Bitcoin mainnet address (it starts with bc1, 1 or 3).';
  const why = /^bc1/i.test(a) ? segwitProblem(a) : /^[13][1-9A-HJ-NP-Za-km-z]{24,34}$/.test(a) ? base58Problem(a) : 'not a Bitcoin address';
  return why ? 'That Bitcoin address cannot be used: ' + why + '. Withdrawals are paid on the Bitcoin network only.' : '';
}
// The form block explorers and the APIs use: bech32 in small letters, Base58 as typed.
const normalize = (address) => { const a = String(address || '').trim(); return /^(bc|tb|bcrt)1/i.test(a) ? a.toLowerCase() : a; };
const hint = (a) => a.slice(0, 6) + '…' + a.slice(-4);

// ---------------- amounts ----------------
const SATS_PER_BTC = 100000000n;
// Dollars (cents) to satoshis at a price in cents per BTC, rounded half up, integers only.
function satsFor(cents, usdPerBtcCents) {
  const c = BigInt(Math.round(Number(cents))), p = BigInt(Math.round(Number(usdPerBtcCents)));
  if (c < 0n || p <= 0n) return null;
  return Number((c * SATS_PER_BTC * 2n + p) / (2n * p));
}
// Satoshis to cents at a price, rounded up (a cost TokenBlox pays is never understated).
function centsFor(sats, usdPerBtcCents) {
  const s = BigInt(Math.round(Number(sats))), p = BigInt(Math.round(Number(usdPerBtcCents)));
  return Number((s * p + SATS_PER_BTC - 1n) / SATS_PER_BTC);
}
const btcText = (sats) => { if (!Number.isFinite(Number(sats))) return '—'; const s = BigInt(Math.round(Number(sats))); return (s / SATS_PER_BTC).toString() + '.' + (s % SATS_PER_BTC).toString().padStart(8, '0'); };

module.exports = { NETS, addressProblem, normalize, hint, satsFor, centsFor, btcText };
