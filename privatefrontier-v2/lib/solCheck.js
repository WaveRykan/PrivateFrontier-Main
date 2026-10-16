// Solana, read from Helius (owner decision, October 2026: Helius only), for lib/nowpayments.js
// settlement proof of SOL, USDC and USDT on Solana and the lib/holdings.js reserve reading. Its own
// code: nothing here reuses the Ethereum or Bitcoin checks.
//
// Switched off until the owner sets, in the server environment:
//   SOL_RPC_URL   the Helius Solana mainnet RPC endpoint (https://mainnet.helius-rpc.com/?api-key=…).
//                 It holds an API key, so it is never logged or shown. One provider: no second one
//                 is read (SOL_RPC_URL_2 is ignored).
// Optional: SOL_PRICE_SOURCES (default "coinbase,kraken"; at least two), SOL_PRICE_MAX_SPREAD_PCT
// (default 1: the sources must agree within this). SOL_PRICE_TEST_BASE is for tests only.
//
// A payout transaction counts only when Helius reports, every time it is asked:
//   - the endpoint is Solana mainnet (its genesis hash),
//   - the transaction is finalized (commitment "finalized": it can no longer be rolled back), both
//     in getTransaction and in getSignatureStatuses (the same slot, no error), and did not fail,
//   - it carries the expected signature,
//   - SOL: TokenBlox's wallet account's lamport balance went up by the amount; USDC / USDT: token
//     balances whose owner is TokenBlox's wallet, whose mint is exactly the USDC or USDT mint
//     (lib/sol.js MINTS) and whose program is the SPL Token program went up by the amount (a
//     look-alike token, another owner or another mint never counts),
//   - its block time is not older than the order (2 hours of tolerance).
// Anything else, Helius not answering included, leaves the payment unsettled ("pending" or
// "error"); nothing is ever assumed. Network calls happen only in the payout job, never in a request.
const sol = require('./sol');

const MAINNET_GENESIS = '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d';
const clean = (u) => String(u || '').trim().replace(/\/+$/, '');
const urlOk = (u) => /^https:\/\/[^\s]+$/i.test(u) || (process.env.NODE_ENV !== 'production' && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(u));
function rpcUrl() { return clean(process.env.SOL_RPC_URL); }
function configured() { return urlOk(rpcUrl()); }
function setupProblem() { return configured() ? '' : 'SOL_RPC_URL must be the Helius Solana mainnet RPC address (https).'; }

let rpcId = 0;
async function rpcAt(url, method, params, fetchImpl = globalThis.fetch) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 10000);
  try {
    const res = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }), signal: ctl.signal });
    if (!res.ok) throw new Error('Helius answered HTTP ' + res.status);
    const body = await res.json();
    if (body.error) throw new Error('Helius refused ' + method + ' (' + String(body.error.message || body.error.code || 'error').slice(0, 120) + ')');
    return body.result;
  } catch (err) {
    // Never include the URL (it holds the API key).
    throw new Error(err.name === 'AbortError' ? 'Helius did not answer within 10 seconds' : String(err.message || err).replace(/https?:\/\/\S+/g, '[rpc]'));
  } finally { clearTimeout(timer); }
}
// The endpoint must be Solana mainnet (a devnet or testnet endpoint would show free test coins).
const mainnetSeen = new Map();
async function requireMainnet(url, fetchImpl) {
  if (mainnetSeen.get(url) === true) return;
  const g = await rpcAt(url, 'getGenesisHash', [], fetchImpl);
  if (g !== MAINNET_GENESIS) throw new Error('SOL_RPC_URL is not a Solana mainnet endpoint');
  mainnetSeen.set(url, true);
}
const keyOf = (k) => (typeof k === 'string' ? k : k?.pubkey || '');
// What one transaction moved into `address`, net: SOL (mint null) in lamports, or a token in its
// base units. Every account of the wallet counts, before and after, so money that only moves
// between the wallet's own accounts is never income:
//   - a token: the sum of the wallet's balances of exactly `mint` under the SPL Token program
//     after the transaction, less the same sum before it. An account in preTokenBalances that is
//     missing afterwards (closed in the transaction) counts as gone, so moving tokens from one of
//     the wallet's accounts to another and closing the first is zero, not the amount moved.
//   - SOL: the wallet account's lamports plus the lamports of every token account the wallet owns
//     (before or after), so the rent a closed token account returns to the wallet is zero too.
// Returns null when an answer is incomplete.
function received(tx, address, mint) {
  const meta = tx?.meta, keys = tx?.transaction?.message?.accountKeys || [];
  if (!meta) return null;
  const tokenLists = [meta.preTokenBalances || [], meta.postTokenBalances || []];
  if (!mint) {
    const accounts = new Set();
    const own = keys.findIndex((k) => keyOf(k) === address);
    if (own >= 0) accounts.add(own);
    for (const list of tokenLists) for (const b of list) if (b.owner === address) accounts.add(b.accountIndex);
    let total = 0n;
    for (const i of accounts) {
      const pre = meta.preBalances?.[i], post = meta.postBalances?.[i];
      if (!Number.isSafeInteger(i) || !Number.isSafeInteger(pre) || !Number.isSafeInteger(post)) return null;
      total += BigInt(post) - BigInt(pre);
    }
    return total;
  }
  const sum = (list) => {
    let total = 0n;
    for (const b of list) {
      if (b.owner !== address || b.mint !== mint || (b.programId && b.programId !== sol.TOKEN_PROGRAM)) continue;
      const amount = String(b?.uiTokenAmount?.amount ?? '');
      if (!/^\d+$/.test(amount)) return null;
      total += BigInt(amount);
    }
    return total;
  };
  const before = sum(tokenLists[0]), after = sum(tokenLists[1]);
  return before === null || after === null ? null : after - before;
}
// The proof for one payout transaction. Returns { state: verified | pending | rejected | error,
// reason, units (18 decimals) }. Throws (the caller records "error") when Helius cannot be read.
async function prove(signature, { address, mint = null, decimals, unit, notBeforeMs, fetchImpl = globalThis.fetch }) {
  if (!sol.signatureOk(signature)) return { state: 'rejected', reason: 'The payout transaction id is not a Solana transaction signature.' };
  if (!configured()) return { state: 'error', reason: setupProblem() };
  if (!address) return { state: 'error', reason: 'No Solana payout wallet is set for this coin.' };
  const url = rpcUrl();
  await requireMainnet(url, fetchImpl);
  const tx = await rpcAt(url, 'getTransaction', [signature, { encoding: 'jsonParsed', commitment: 'finalized', maxSupportedTransactionVersion: 0 }], fetchImpl);
  if (!tx) return { state: 'pending', reason: 'The payout transaction is not finalized on Solana yet (Helius).' };
  if (!(tx.transaction?.signatures || []).includes(signature)) return { state: 'error', reason: 'Helius answered for another transaction.' };
  if (tx.meta?.err !== null && tx.meta?.err !== undefined) return { state: 'rejected', reason: 'The payout transaction failed on Solana.' };
  // A second, independent question to Helius: the signature's own status must agree.
  const st = (await rpcAt(url, 'getSignatureStatuses', [[signature], { searchTransactionHistory: true }], fetchImpl))?.value?.[0];
  if (!st || st.confirmationStatus !== 'finalized') return { state: 'pending', reason: 'Helius does not report the payout transaction as finalized yet.' };
  if (st.err !== null && st.err !== undefined) return { state: 'rejected', reason: 'The payout transaction failed on Solana.' };
  if (!Number.isSafeInteger(tx.slot) || st.slot !== tx.slot) return { state: 'error', reason: 'Helius\'s answers about the payout transaction do not agree (slot).' };
  const got = received(tx, address, mint);
  if (got === null) return { state: 'error', reason: 'Helius\'s answer is incomplete.' };
  if (got <= 0n) return { state: 'rejected', reason: 'The payout transaction pays nothing in ' + unit + (mint ? ' (mint ' + mint + ')' : '') + ' to TokenBlox\'s Solana payout wallet.' };
  const time = Number(tx.blockTime) * 1000;
  if (!Number.isFinite(time) || time < notBeforeMs - 2 * 3600000) return { state: 'rejected', reason: 'The payout transaction is older than the order.' };
  const scale = 10n ** BigInt(18 - decimals);
  return { state: 'verified', units: got * scale, reason: 'On Solana (finalized, Helius): ' + require('./nowpayments').unitsText(got * scale) + ' ' + unit + ' to the payout wallet.' };
}

// Finalized balances of `address` on Helius: lamports and each token mint.
async function balances(address, mints, { fetchImpl = globalThis.fetch } = {}) {
  if (!configured()) throw new Error(setupProblem());
  const url = rpcUrl();
  await requireMainnet(url, fetchImpl);
  const lamports = await rpcAt(url, 'getBalance', [address, { commitment: 'finalized' }], fetchImpl);
  if (!Number.isSafeInteger(lamports?.value) || lamports.value < 0) throw new Error('Helius gave an unreadable SOL balance');
  const tokens = {};
  for (const mint of mints) {
    const r = await rpcAt(url, 'getTokenAccountsByOwner', [address, { mint }, { encoding: 'jsonParsed', commitment: 'finalized' }], fetchImpl);
    if (!Array.isArray(r?.value)) throw new Error('Helius gave no token account list');
    let sum = 0n;
    for (const a of r.value) {
      const info = a?.account?.data?.parsed?.info;
      if (!info || info.mint !== mint || info.owner !== address || !/^\d+$/.test(String(info.tokenAmount?.amount ?? ''))) throw new Error('Helius gave an unreadable token balance');
      sum += BigInt(info.tokenAmount.amount);
    }
    tokens[mint] = sum;
  }
  return { lamports: BigInt(lamports.value), tokens };
}

// The SOL price in USD cents: two public tickers that must agree; the lower one counts.
const PRICE_SOURCES = {
  coinbase: { url: 'https://api.coinbase.com/v2/prices/SOL-USD/spot', read: (j) => j?.data?.currency === 'USD' && j.data.amount },
  kraken: { url: 'https://api.kraken.com/0/public/Ticker?pair=SOLUSD', read: (j) => !(j?.error || []).length && Object.values(j?.result || {})[0]?.c?.[0] },
  bitstamp: { url: 'https://www.bitstamp.net/api/v2/ticker/solusd/', read: (j) => j?.last }
};
function priceSources() {
  const names = [...new Set(String(process.env.SOL_PRICE_SOURCES || 'coinbase,kraken').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean))];
  return names.length >= 2 && names.every((n) => PRICE_SOURCES[n]) ? names : [];
}
function sourceUrl(name) {
  const base = process.env.NODE_ENV !== 'production' ? clean(process.env.SOL_PRICE_TEST_BASE) : '';
  return base ? base + '/' + name : PRICE_SOURCES[name].url;
}
function maxSpreadBps() { const v = Number(process.env.SOL_PRICE_MAX_SPREAD_PCT); return Number.isFinite(v) && v >= 0.1 && v <= 3 ? Math.round(v * 100) : 100; }
async function lowerPriceCents({ fetchImpl = globalThis.fetch } = {}) {
  const names = priceSources();
  if (names.length < 2) throw new Error('SOL_PRICE_SOURCES must name at least two known price sources (coinbase, kraken, bitstamp).');
  const got = [];
  for (const name of names) {
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 10000);
    try {
      const res = await fetchImpl(sourceUrl(name), { signal: ctl.signal, headers: { Accept: 'application/json' } });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const v = Number(PRICE_SOURCES[name].read(await res.json()));
      if (!(v > 0.01 && v < 1000000)) throw new Error('no usable SOL price');
      got.push(Math.round(v * 100));
    } catch (err) { throw new Error('the ' + name + ' SOL price: ' + String(err.message || err).replace(/https?:\/\/\S+/g, '[url]')); } finally { clearTimeout(timer); }
  }
  const lo = Math.min(...got), hi = Math.max(...got);
  if ((hi - lo) * 10000 > lo * maxSpreadBps()) throw new Error('the SOL price sources disagree by more than ' + (maxSpreadBps() / 100) + '%');
  return lo;
}

module.exports = { MAINNET_GENESIS, configured, setupProblem, rpcUrl, rpcAt, received, prove, balances, lowerPriceCents, priceSources, PRICE_SOURCES };
