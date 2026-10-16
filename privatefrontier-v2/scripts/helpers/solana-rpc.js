'use strict';
// Test stand-in for the Helius Solana mainnet RPC (lib/solCheck.js, SOL_RPC_URL) and two SOL price
// sources. No network: fetchImpl answers in memory. Used by scripts/nowpayments-smoke.js.
const crypto = require('crypto');
const { base58 } = require('./nowpayments-api');
const sol = require('../../lib/sol');
const { MAINNET_GENESIS } = require('../../lib/solCheck');

// A real wallet address (an ed25519 public key, on the curve).
function walletAddress() { return base58(crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).subarray(-32)); }
// A program-derived address (off the curve), like an associated token account.
function offCurveAddress() { for (;;) { const b = crypto.randomBytes(32); if (!sol.onCurve(b)) return base58(b); } }

function solanaRpc({ base = 'http://127.0.0.1:3' } = {}) {
  const txs = new Map(); // signature -> getTransaction answer (finalized)
  const statuses = new Map(); // signature -> getSignatureStatuses entry, when not derived from txs
  const wallets = new Map(); // address -> { lamports, tokens: { mint: amount } }
  const state = { down: false, genesis: MAINNET_GENESIS, calls: [] };
  const prices = { coinbase: '125.00', kraken: '125.40', bitstamp: '125.10' };
  // A transaction as getTransaction (jsonParsed) shows it. `to` receives `amount` (lamports for
  // SOL, base units for a token of `mint`); `owner` (default `to`) owns the receiving token account.
  function tx(signature, { to, amount, mint = null, owner = null, slot = 300000000, blockTime = Math.floor(Date.now() / 1000), err = null, programId = sol.TOKEN_PROGRAM, from = walletAddress() }) {
    const keys = [{ pubkey: from, signer: true, writable: true }, { pubkey: to, signer: false, writable: true }];
    const meta = { err, fee: 5000, preBalances: [5000000000, 1000000000], postBalances: [5000000000 - 5000, 1000000000], preTokenBalances: [], postTokenBalances: [] };
    if (!mint) { meta.postBalances[1] += Number(amount); meta.postBalances[0] -= Number(amount); }
    else {
      keys.push({ pubkey: offCurveAddress(), signer: false, writable: true }, { pubkey: offCurveAddress(), signer: false, writable: true });
      // Every account has a lamport balance (token accounts hold their rent, unchanged here).
      meta.preBalances.push(2039280, 2039280); meta.postBalances.push(2039280, 2039280);
      const bal = (i, o, a) => ({ accountIndex: i, mint, owner: o, programId, uiTokenAmount: { amount: String(a), decimals: 6, uiAmountString: String(a) } });
      meta.preTokenBalances = [bal(2, from, 900000000), bal(3, owner || to, 5000000)];
      meta.postTokenBalances = [bal(2, from, 900000000 - Number(amount)), bal(3, owner || to, 5000000 + Number(amount))];
    }
    return { slot, blockTime, meta, transaction: { signatures: [signature], message: { accountKeys: keys } }, version: 0 };
  }
  const put = (signature, t) => txs.set(signature, structuredClone(t));
  const res = (status, body) => ({ ok: status === 200, status, json: async () => body, text: async () => JSON.stringify(body) });
  async function fetchImpl(url, opts = {}) {
    const u = new URL(url);
    if (u.pathname.startsWith('/price/')) {
      const name = u.pathname.slice(7), v = prices[name];
      if (name === 'coinbase') return res(200, { data: { base: 'SOL', currency: 'USD', amount: v } });
      if (name === 'kraken') return res(200, { error: [], result: { SOLUSD: { c: [v, '1'] } } });
      return res(200, { last: v });
    }
    if (state.down) return res(503, { error: 'unavailable' });
    const { id, method, params } = JSON.parse(opts.body);
    state.calls.push(method);
    const answer = (result) => res(200, { jsonrpc: '2.0', id, result });
    if (method === 'getGenesisHash') return answer(state.genesis);
    if (method === 'getTransaction') {
      if (params?.[1]?.commitment !== 'finalized' || params?.[1]?.encoding !== 'jsonParsed') return res(200, { jsonrpc: '2.0', id, error: { code: -32602, message: 'test stand-in wants finalized jsonParsed' } });
      return answer(txs.get(params[0]) || null);
    }
    if (method === 'getSignatureStatuses') {
      const sig = params[0][0], t = txs.get(sig);
      return answer({ context: { slot: 300000100 }, value: [statuses.has(sig) ? statuses.get(sig) : t ? { slot: t.slot, confirmations: null, err: t.meta.err, confirmationStatus: 'finalized' } : null] });
    }
    if (method === 'getBalance') return answer({ context: { slot: 1 }, value: wallets.get(params[0])?.lamports || 0 });
    if (method === 'getTokenAccountsByOwner') {
      const w = wallets.get(params[0]), mint = params[1]?.mint, amount = w?.tokens?.[mint];
      return answer({ context: { slot: 1 }, value: amount === undefined ? [] : [{ pubkey: offCurveAddress(), account: { data: { parsed: { info: { mint, owner: params[0], tokenAmount: { amount: String(amount), decimals: 6 } } } } } }] });
    }
    return res(200, { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
  }
  return { base, txs, statuses, wallets, prices, state, tx, put, fetchImpl, env: { SOL_RPC_URL: base + '/?api-key=test-helius-key', SOL_PRICE_TEST_BASE: base + '/price' } };
}

module.exports = { solanaRpc, walletAddress, offCurveAddress };
