// Ethereum addresses for manual USDT (ERC-20) payouts (lib/cash.js PAYOUTS.manual_usdt).
//
// An address is 0x plus 40 hex digits. Mixed-case addresses carry the EIP-55 checksum (each
// letter is upper case when the matching nibble of keccak256(lower-case address) is 8 or more);
// a wrong checksum means a typo, so it is refused. An all-lower or all-upper address has no
// checksum, so it is accepted and stored in its checksummed form, which the owner's wallet app
// checks again when the payout is sent. Keccak-256 (the original Keccak padding, not SHA3-256) is
// written out here because Node's crypto does not offer it.
const MASK = (1n << 64n) - 1n;
const RC = [0x1n, 0x8082n, 0x800000000000808an, 0x8000000080008000n, 0x808bn, 0x80000001n, 0x8000000080008081n, 0x8000000000008009n, 0x8an, 0x88n, 0x80008009n, 0x8000000an, 0x8000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n, 0x8000000000008002n, 0x8000000000000080n, 0x800an, 0x800000008000000an, 0x8000000080008081n, 0x8000000000008080n, 0x80000001n, 0x8000000080008008n];
// Rotation offsets r[x][y].
const ROT = [[0, 36, 3, 41, 18], [1, 44, 10, 45, 2], [62, 6, 43, 15, 61], [28, 55, 25, 21, 56], [27, 20, 39, 8, 14]].map((r) => r.map(BigInt));
const rotl = (v, n) => (n ? ((v << n) | (v >> (64n - n))) & MASK : v);

function keccakF(s) {
  for (let round = 0; round < 24; round++) {
    const c = [0, 1, 2, 3, 4].map((x) => s[x] ^ s[x + 5] ^ s[x + 10] ^ s[x + 15] ^ s[x + 20]);
    for (let x = 0; x < 5; x++) { const d = c[(x + 4) % 5] ^ rotl(c[(x + 1) % 5], 1n); for (let y = 0; y < 25; y += 5) s[x + y] ^= d; }
    const b = new Array(25);
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) b[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(s[x + 5 * y], ROT[x][y]);
    for (let x = 0; x < 5; x++) for (let y = 0; y < 5; y++) s[x + 5 * y] = b[x + 5 * y] ^ (~b[(x + 1) % 5 + 5 * y] & MASK & b[(x + 2) % 5 + 5 * y]);
    s[0] ^= RC[round];
  }
}
// keccak256 of a Buffer or string, as hex.
function keccak256(input) {
  const data = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  const rate = 136;
  const padded = Buffer.alloc(Math.floor(data.length / rate) * rate + rate);
  data.copy(padded);
  padded[data.length] ^= 0x01;
  padded[padded.length - 1] ^= 0x80;
  const s = new Array(25).fill(0n);
  for (let off = 0; off < padded.length; off += rate) {
    for (let i = 0; i < rate / 8; i++) s[i] ^= padded.readBigUInt64LE(off + i * 8);
    keccakF(s);
  }
  const out = Buffer.alloc(32);
  for (let i = 0; i < 4; i++) out.writeBigUInt64LE(s[i], i * 8);
  return out.toString('hex');
}

// The EIP-55 form of a 0x + 40 hex address.
function checksumAddress(address) {
  const hex = String(address).slice(2).toLowerCase();
  const hash = keccak256(hex);
  return '0x' + [...hex].map((ch, i) => (parseInt(hash[i], 16) >= 8 ? ch.toUpperCase() : ch)).join('');
}
// '' when the address can receive USDT (ERC-20), else why not.
function addressProblem(address) {
  const a = String(address || '').trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(a)) return 'Enter an Ethereum address: 0x followed by 40 letters and digits (0-9, a-f).';
  if (/^0x0{40}$/i.test(a)) return 'That is the empty (zero) address. Enter your own wallet address.';
  const body = a.slice(2);
  const mixed = body !== body.toLowerCase() && body !== body.toUpperCase();
  if (mixed && checksumAddress(a) !== a) return 'That address has a typo (its upper and lower case letters do not match its checksum). Copy it again from your wallet.';
  return '';
}

module.exports = { keccak256, checksumAddress, addressProblem };
