// Proof of a manual USDT (ERC-20) payout (lib/cash.js confirmManualPayout).
//
// A transaction hash alone proves nothing: it can belong to a failed transaction, another token,
// another address or another amount. With ETH_RPC_URL set (an Ethereum mainnet JSON-RPC
// endpoint, for example from Infura or Alchemy; it may contain an API key, so it is never logged
// or shown), the payout job reads the transaction's receipt and block and marks the payout paid
// only when all of these hold:
//   - the node is Ethereum mainnet (eth_chainId 0x1);
//   - the receipt is for this hash and its status is success (0x1);
//   - Transfer events of the USDT contract (0xdAC17F958D2ee523a2206206994597C13D831ec7, 6 decimals)
//     to the player's payout address add up to exactly the payout (cents × 10,000 units);
//   - when PAYOUT_FROM_ADDRESS is set, every one of those transfers comes from that address;
//   - the block is not older than the withdrawal request;
//   - it has at least ETH_MIN_CONFIRMATIONS confirmations (default 12).
// A transaction that is not found or not confirmed enough yet stays pending; one that breaks a rule
// is rejected and never pays out. Network calls happen only in the payout job, never in a request.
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
function minConfirmations() {
  const n = Number(process.env.ETH_MIN_CONFIRMATIONS);
  return Number.isInteger(n) && n >= 1 && n <= 1000 ? n : 12;
}
function fromAddress() {
  const a = String(process.env.PAYOUT_FROM_ADDRESS || '').trim();
  return a && !eth.addressProblem(a) ? a.toLowerCase() : '';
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
  if (from && detail.from.some((f) => f !== from)) return { state: 'rejected', reason: 'The USDT did not come from the payout wallet (PAYOUT_FROM_ADDRESS).', detail };
  if (Number(blockTime) * 1000 < notBeforeMs) return { state: 'rejected', reason: 'The transaction is older than the withdrawal request, so it cannot be this payout.', detail };
  if (detail.confirmations < minConf) return { state: 'pending', reason: 'Waiting for confirmations (' + detail.confirmations + ' of ' + minConf + ').', detail };
  return { state: 'verified', reason: 'Verified on Ethereum: ' + formatUnits(units) + ' USDT to the payout address, ' + detail.confirmations + ' confirmations.', detail };
}
function formatUnits(units) { const s = units.toString().padStart(7, '0'); return s.slice(0, -6) + '.' + s.slice(-6).replace(/0{1,4}$/, ''); }

module.exports = { configured, minConfirmations, fetchEvidence, check, USDT_CONTRACT, TRANSFER_TOPIC, topicFor };
