// Solana addresses, transaction signatures and the token mints TokenBlox accepts
// (lib/nowpayments.js: SOL, USDC and USDT on Solana).
//
// A wallet address is a base58 ed25519 public key (32 bytes) that lies on the curve. Addresses
// off the curve are program-derived (for example a token account, "associated token account"),
// which a payout must never go to directly, and are refused, as are the token mints and the
// system programs themselves. Only public addresses are handled here; a private key never is.
//
// Token mints (verified October 2026 against Solana mainnet: SPL Token program accounts, 6 decimals;
// USDC from Circle's Solana page, USDT from Solscan's verified USDT mint):
//   USDC  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v
//   USDT  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB
// Look-alike "USDC" / "USDT" tokens exist on Solana; only these mints count as payment.
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const MINTS = { USDC_SOL: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', USDT_SOL: 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB' };
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const SYSTEM = new Set(['11111111111111111111111111111111', TOKEN_PROGRAM, 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL', ...Object.values(MINTS)]);

function base58Decode(s) {
  if (typeof s !== 'string' || !s) return null;
  let n = 0n;
  for (const c of s) { const i = B58.indexOf(c); if (i < 0) return null; n = n * 58n + BigInt(i); }
  let hex = n.toString(16); if (hex.length % 2) hex = '0' + hex;
  const lead = s.match(/^1*/)[0].length;
  return Buffer.concat([Buffer.alloc(lead), n ? Buffer.from(hex, 'hex') : Buffer.alloc(0)]);
}

// ed25519: is this 32-byte encoding a point on the curve? (RFC 8032, 5.1.3 decoding.)
const P = 2n ** 255n - 19n;
const mod = (a) => ((a % P) + P) % P;
function pow(b, e) { let r = 1n; b = mod(b); while (e > 0n) { if (e & 1n) r = r * b % P; b = b * b % P; e >>= 1n; } return r; }
const D = mod(-121665n * pow(121666n, P - 2n));
const SQRT_M1 = pow(2n, (P - 1n) / 4n);
function onCurve(bytes) {
  if (!bytes || bytes.length !== 32) return false;
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(i === 31 ? bytes[i] & 0x7f : bytes[i]);
  if (y >= P) return false;
  const u = mod(y * y - 1n), v = mod(D * y * y + 1n);
  let x = mod(u * pow(v, 3n) * pow(u * pow(v, 7n), (P - 5n) / 8n));
  const vx2 = mod(v * x * x);
  if (vx2 === u) return true;
  if (vx2 === mod(-u)) { x = mod(x * SQRT_M1); return true; }
  return false;
}

// '' for a usable Solana wallet address, else what is wrong with it.
function addressProblem(address) {
  const a = String(address || '').trim();
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a)) return 'not a Solana address';
  const raw = base58Decode(a);
  if (!raw || raw.length !== 32) return 'not a Solana address';
  if (SYSTEM.has(a)) return 'this is a program or token mint, not a wallet';
  if (!onCurve(raw)) return 'this is a program-derived address (for example a token account), not a wallet: use the wallet\'s own address';
  return '';
}
// A transaction signature: base58, 64 bytes.
function signatureOk(sig) {
  const s = String(sig || '');
  if (!/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(s)) return false;
  const raw = base58Decode(s);
  return Boolean(raw) && raw.length === 64;
}

module.exports = { MINTS, TOKEN_PROGRAM, addressProblem, signatureOk, onCurve, base58Decode };
