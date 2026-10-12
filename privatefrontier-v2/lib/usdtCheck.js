// Proof of a manual USDT (ERC-20) payout (lib/cash.js confirmManualPayout).
//
// A transaction hash alone proves nothing: it can belong to a failed transaction, another token,
// another address or another amount. Manual payouts therefore need both (owner decision, October
// 2026; there is no checklist-only way to mark a payout paid):
//   - ETH_RPC_URL: an Ethereum mainnet JSON-RPC endpoint (https; for example from Infura or
//     Alchemy). It may contain an API key, so it is never logged or shown.
//   - PAYOUT_FROM_ADDRESS: TokenBlox's payout wallet. Payouts must come from it.
// The payout job reads the transaction's receipt and block and marks the payout paid only when all
// of these hold:
//   - the node is Ethereum mainnet (eth_chainId 0x1);
//   - the receipt is for this hash and its status is success (0x1);
//   - Transfer events of the USDT contract (0xdAC17F958D2ee523a2206206994597C13D831ec7, 6 decimals)
//     to the player's payout address add up to exactly the payout (cents × 10,000 units);
//   - every one of those transfers comes from PAYOUT_FROM_ADDRESS;
//   - the block is not older than the withdrawal request;
//   - it has at least ETH_MIN_CONFIRMATIONS confirmations (never fewer than 12).
// A transaction that is not found or not confirmed enough yet stays pending; one that breaks a rule
// is rejected and never pays out. Before a "not sent" refund, sentSince() checks that the payout
// wallet has no transaction waiting to be mined and that no USDT went to the player's address since
// the request. Network calls happen only in the payout job, never in a request.
const eth = require('./eth');

const USDT_CONTRACT = '0xdac17f958d2ee523a2206206994597c13d831ec7';
const USDT_UNITS_PER_CENT = 10000n; // 6 decimals: $1 = 1,000,000 units.
const TRANSFER_TOPIC = '0x' + eth.keccak256('Transfer(address,address,uint256)');
const MAINNET = '0x1';

function rpcUrl() { return String(process.env.ETH_RPC_URL || '').trim(); }
// https only; a local http endpoint is accepted outside production (tests).
function configured() {
  const u = rpcUrl();
  return /^https:\/\/[^\s]+$/i.test(u) || (process.env.NODE_ENV !== 'production' && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i.test(u));
}
// 12 is the floor: ETH_MIN_CONFIRMATIONS can only ask for more.
const MIN_CONFIRMATIONS = 12;
function minConfirmations() {
  const n = Number(process.env.ETH_MIN_CONFIRMATIONS);
  return Number.isInteger(n) && n >= MIN_CONFIRMATIONS && n <= 1000 ? n : MIN_CONFIRMATIONS;
}
function fromAddress() {
  const a = String(process.env.PAYOUT_FROM_ADDRESS || '').trim();
  return a && !eth.addressProblem(a) ? a.toLowerCase() : '';
}
// Manual payouts can be started, verified and refunded only when both are set.
function ready() { return configured() && Boolean(fromAddress()); }
function setupProblem() {
  if (!configured()) return 'ETH_RPC_URL is not set to an https Ethereum mainnet node, so payouts cannot be verified on chain.';
  if (!fromAddress()) return 'PAYOUT_FROM_ADDRESS is not set to a valid Ethereum address (TokenBlox\'s payout wallet).';
  return '';
}
const topicFor = (address) => '0x' + '0'.repeat(24) + String(address).slice(2).toLowerCase();
const hexNum = (h) => (typeof h === 'string' && /^0x[0-9a-f]+$/i.test(h) ? BigInt(h) : null);

let rpcId = 0;
async function rpc(method, params) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 10000);
  try {
    const res = await fetch(rpcUrl(), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }), signal: ctl.signal });
    if (!res.ok) throw new Error('the Ethereum node answered HTTP ' + res.status);
    const body = await res.json();
    if (body.error) throw new Error('the Ethereum node refused ' + method + ' (' + String(body.error.message || body.error.code || 'error').slice(0, 120) + ')');
    return body.result;
  } catch (err) {
    // Never include the URL (it may hold an API key).
    throw new Error(err.name === 'AbortError' ? 'the Ethereum node did not answer within 10 seconds' : String(err.message || err).replace(/https?:\/\/\S+/g, '[node]'));
  } finally { clearTimeout(timer); }
}
// Everything check() needs, read from the node.
async function fetchEvidence(txHash) {
  const chainId = await rpc('eth_chainId', []);
  const receipt = await rpc('eth_getTransactionReceipt', [txHash]);
  if (!receipt) return { chainId, receipt: null };
  const block = await rpc('eth_getBlockByNumber', [receipt.blockNumber, false]);
  const latest = await rpc('eth_blockNumber', []);
  return { chainId, receipt, block, latest };
}

// { state: 'verified' | 'pending' | 'rejected' | 'error', reason, detail }
function check(ev, { txHash, address, payoutCents, notBeforeMs, from = fromAddress(), minConf = minConfirmations() }) {
  if (!from) return { state: 'error', reason: 'PAYOUT_FROM_ADDRESS is not set, so the sender cannot be checked.' };
  minConf = Math.max(MIN_CONFIRMATIONS, Number(minConf) || 0);
  if (!ev || String(ev.chainId).toLowerCase() !== MAINNET) return { state: 'error', reason: 'ETH_RPC_URL is not an Ethereum mainnet node (chain ' + String(ev?.chainId) + ').' };
  const r = ev.receipt;
  if (!r) return { state: 'pending', reason: 'The transaction is not on the chain yet (or the hash is wrong).' };
  if (String(r.transactionHash || '').toLowerCase() !== String(txHash).toLowerCase()) return { state: 'error', reason: 'The node answered for another transaction.' };
  const blockNumber = hexNum(r.blockNumber), latest = hexNum(ev.latest), blockTime = hexNum(ev.block?.timestamp);
  if (blockNumber === null || latest === null || blockTime === null) return { state: 'error', reason: 'The node\'s answer is incomplete.' };
  const detail = { blockNumber: Number(blockNumber), blockTime: new Date(Number(blockTime) * 1000).toISOString(), confirmations: Number(latest - blockNumber + 1n) };
  if (String(r.status).toLowerCase() !== '0x1') return { state: 'rejected', reason: 'The transaction failed on the chain (status ' + String(r.status) + '). Nothing was sent.', detail };
  const logs = (r.logs || []).filter((l) => !l.removed && String(l.topics?.[0] || '').toLowerCase() === TRANSFER_TOPIC && (l.topics || []).length === 3);
  const toTopic = topicFor(address);
  const toPlayer = logs.filter((l) => String(l.topics[2]).toLowerCase() === toTopic);
  const usdt = toPlayer.filter((l) => String(l.address || '').toLowerCase() === USDT_CONTRACT);
  if (!usdt.length) {
    const reason = toPlayer.length ? 'The transaction sent another token to the player\'s address, not USDT (ERC-20).'
      : logs.some((l) => String(l.address || '').toLowerCase() === USDT_CONTRACT) ? 'The transaction sent USDT to another address, not the player\'s payout address.'
        : 'The transaction has no USDT transfer to the player\'s payout address.';
    return { state: 'rejected', reason, detail };
  }
  let units = 0n;
  for (const l of usdt) { const v = hexNum(l.data); if (v === null) return { state: 'error', reason: 'A transfer amount could not be read.' }; units += v; }
  detail.units = units.toString();
  detail.from = [...new Set(usdt.map((l) => '0x' + String(l.topics[1]).slice(-40).toLowerCase()))];
  const expected = BigInt(payoutCents) * USDT_UNITS_PER_CENT;
  if (units !== expected) return { state: 'rejected', reason: 'The transaction sent ' + formatUnits(units) + ' USDT; the payout is ' + formatUnits(expected) + ' USDT.', detail };
  if (detail.from.some((f) => f !== from)) return { state: 'rejected', reason: 'The USDT did not come from the payout wallet (PAYOUT_FROM_ADDRESS).', detail };
  if (Number(blockTime) * 1000 < notBeforeMs) return { state: 'rejected', reason: 'The transaction is older than the withdrawal request, so it cannot be this payout.', detail };
  if (detail.confirmations < minConf) return { state: 'pending', reason: 'Waiting for confirmations (' + detail.confirmations + ' of ' + minConf + ').', detail };
  return { state: 'verified', reason: 'Verified on Ethereum: ' + formatUnits(units) + ' USDT to the payout address, ' + detail.confirmations + ' confirmations.', detail };
}
// Before a "not sent" refund: is any USDT on its way to, or already at, the player's address?
//   wait  - the payout wallet has a transaction that is not mined yet (it could be this payout);
//   sent  - since the request, USDT went to the address from the payout wallet, or exactly the
//           payout amount from anyone: never refund, the owner records that transaction instead;
//   clear - neither, up to the latest block (the node must be in sync);
//   error - the node cannot be read or is not mainnet.
// Ethereum makes one block every 12 seconds at most, so starting `elapsed / 12 s` blocks back
// (plus 100) always reaches back before the request.
async function sentSince({ address, payoutCents, sinceMs, nowMs = Date.now() }) {
  const from = fromAddress();
  if (!from) return { state: 'error', reason: 'PAYOUT_FROM_ADDRESS is not set.' };
  if (String(await rpc('eth_chainId', [])).toLowerCase() !== MAINNET) return { state: 'error', reason: 'ETH_RPC_URL is not an Ethereum mainnet node.' };
  const pending = hexNum(await rpc('eth_getTransactionCount', [from, 'pending'])), mined = hexNum(await rpc('eth_getTransactionCount', [from, 'latest']));
  if (pending === null || mined === null) return { state: 'error', reason: 'The node did not return the payout wallet\'s transaction count.' };
  if (pending > mined) return { state: 'wait', reason: 'The payout wallet has a transaction that is not mined yet; the refund waits until it is.' };
  const latestHex = await rpc('eth_blockNumber', []), latest = hexNum(latestHex);
  const head = await rpc('eth_getBlockByNumber', [latestHex, false]), headTime = hexNum(head?.timestamp);
  if (latest === null || headTime === null) return { state: 'error', reason: 'The node\'s answer is incomplete.' };
  if (nowMs - Number(headTime) * 1000 > 3 * 60000) return { state: 'error', reason: 'The Ethereum node is behind (its newest block is more than 3 minutes old).' };
  const start = Math.max(0, Number(latest) - Math.ceil(Math.max(0, nowMs - sinceMs) / 12000) - 100);
  const expected = BigInt(payoutCents) * USDT_UNITS_PER_CENT, found = [];
  for (let a = start; a <= Number(latest); a += 10000) {
    const b = Math.min(Number(latest), a + 9999);
    const logs = await rpc('eth_getLogs', [{ address: USDT_CONTRACT, topics: [TRANSFER_TOPIC, null, topicFor(address)], fromBlock: '0x' + a.toString(16), toBlock: '0x' + b.toString(16) }]);
    for (const l of logs || []) {
      if (l.removed || (l.topics || []).length !== 3) continue;
      const sender = '0x' + String(l.topics[1]).slice(-40).toLowerCase(), units = hexNum(l.data);
      if (units === null) return { state: 'error', reason: 'A transfer amount could not be read.' };
      if (sender === from || units === expected) found.push({ txHash: String(l.transactionHash || ''), from: sender, units: units.toString(), blockNumber: String(l.blockNumber || '') });
    }
  }
  // The search starts a margin before the request; only transfers mined after it count (an earlier,
  // genuine payout to the same address must not stop this refund). A block whose time cannot be
  // read counts, to stay on the safe side.
  const times = new Map();
  for (const f of found) {
    if (!times.has(f.blockNumber)) { const b = await rpc('eth_getBlockByNumber', [f.blockNumber, false]); times.set(f.blockNumber, hexNum(b?.timestamp)); }
    f.blockTime = times.get(f.blockNumber);
  }
  const after = found.filter((f) => f.blockTime === null || Number(f.blockTime) * 1000 >= sinceMs).map((f) => ({ txHash: f.txHash, from: f.from, units: f.units, blockNumber: Number(hexNum(f.blockNumber) ?? -1) }));
  found.length = 0; found.push(...after);
  if (found.length) return { state: 'sent', reason: 'USDT already went to the player\'s address since the request (' + found.map((f) => formatUnits(BigInt(f.units)) + ' USDT in ' + f.txHash).join('; ') + '). Record that transaction instead; nothing is refunded.', found };
  return { state: 'clear', reason: 'No USDT went to the player\'s address since the request (checked up to block ' + Number(latest) + ').', checkedTo: Number(latest) };
}
function formatUnits(units) { const s = units.toString().padStart(7, '0'); return s.slice(0, -6) + '.' + s.slice(-6).replace(/0{1,4}$/, ''); }

module.exports = { configured, ready, setupProblem, fromAddress, minConfirmations, MIN_CONFIRMATIONS, fetchEvidence, check, sentSince, USDT_CONTRACT, TRANSFER_TOPIC, topicFor };
