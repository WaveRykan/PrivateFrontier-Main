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
// is rejected and never pays out. With ETH_RPC_URL_2 set, every node must agree. A "not sent"
// refund needs a final cancellation transaction (see notSentEvidence below). Network calls happen
// only in the payout job, never in a request.
const eth = require('./eth');

const USDT_CONTRACT = '0xdac17f958d2ee523a2206206994597c13d831ec7';
const USDT_UNITS_PER_CENT = 10000n; // 6 decimals: $1 = 1,000,000 units.
const TRANSFER_TOPIC = '0x' + eth.keccak256('Transfer(address,address,uint256)');
const MAINNET = '0x1';

function rpcUrl() { return String(process.env.ETH_RPC_URL || '').trim(); }
function secondUrl() { return String(process.env.ETH_RPC_URL_2 || '').trim(); }
// https only; a local http endpoint is accepted outside production (tests).
const urlOk = (u) => /^https:\/\/[^\s]+$/i.test(u) || (process.env.NODE_ENV !== 'production' && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i.test(u));
// ETH_RPC_URL_2 is optional, but once set it must be a valid, different node: a second node that is
// set but unusable switches manual payouts off (fail closed) instead of being ignored.
function configured() {
  const second = secondUrl();
  return urlOk(rpcUrl()) && (!second || (urlOk(second) && second !== rpcUrl()));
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
  if (!urlOk(rpcUrl())) return 'ETH_RPC_URL is not set to an https Ethereum mainnet node, so payouts cannot be verified on chain.';
  if (secondUrl() && !urlOk(secondUrl())) return 'ETH_RPC_URL_2 is set but is not an https Ethereum node. Fix it or remove it; payouts stay off until then.';
  if (secondUrl() && secondUrl() === rpcUrl()) return 'ETH_RPC_URL_2 is the same node as ETH_RPC_URL. Use a node from a second provider, or remove it.';
  if (!fromAddress()) return 'PAYOUT_FROM_ADDRESS is not set to a valid Ethereum address (TokenBlox\'s payout wallet).';
  return '';
}
const topicFor = (address) => '0x' + '0'.repeat(24) + String(address).slice(2).toLowerCase();
const hexNum = (h) => (typeof h === 'string' && /^0x[0-9a-f]+$/i.test(h) ? BigInt(h) : null);

let rpcId = 0;
async function rpcAt(url, method, params, fetchImpl = globalThis.fetch) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 10000);
  try {
    const res = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }), signal: ctl.signal });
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
async function fetchEvidence(txHash, url = rpcUrl()) {
  const chainId = await rpcAt(url, 'eth_chainId', []);
  const receipt = await rpcAt(url, 'eth_getTransactionReceipt', [txHash]);
  if (!receipt) return { chainId, receipt: null };
  const block = await rpcAt(url, 'eth_getBlockByNumber', [receipt.blockNumber, false]);
  const latest = await rpcAt(url, 'eth_blockNumber', []);
  return { chainId, receipt, block, latest };
}

// { state: 'verified' | 'pending' | 'rejected' | 'error', reason, detail }
// chainId and contract default to Ethereum mainnet and its USDT contract; only the automatic payout
// payouts (lib/autoPayout.js) pass their chain and token (a test chain and token on a test network).
function check(ev, { txHash, address, payoutCents, notBeforeMs, from = fromAddress(), minConf = minConfirmations(), chainId = MAINNET, contract = USDT_CONTRACT }) {
  if (!from) return { state: 'error', reason: 'PAYOUT_FROM_ADDRESS is not set, so the sender cannot be checked.' };
  minConf = Math.max(MIN_CONFIRMATIONS, Number(minConf) || 0);
  contract = String(contract).toLowerCase();
  if (!ev || String(ev.chainId).toLowerCase() !== String(chainId).toLowerCase()) return { state: 'error', reason: chainId === MAINNET ? 'ETH_RPC_URL is not an Ethereum mainnet node (chain ' + String(ev?.chainId) + ').' : 'The Ethereum node is not on the expected chain (' + String(ev?.chainId) + ', expected ' + chainId + ').' };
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
  const usdt = toPlayer.filter((l) => String(l.address || '').toLowerCase() === contract);
  if (!usdt.length) {
    const reason = toPlayer.length ? 'The transaction sent another token to the player\'s address, not USDT (ERC-20).'
      : logs.some((l) => String(l.address || '').toLowerCase() === contract) ? 'The transaction sent USDT to another address, not the player\'s payout address.'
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
// ---------------- "not sent": proof that no payout can still be mined ----------------
// An Ethereum node can never prove that a transaction was not broadcast (it may sit in another
// node's mempool, be sent privately, or be mined much later). What the chain does prove is nonce
// use: once a transaction from the payout wallet with nonce k is mined and final, no other
// transaction with a nonce ≤ k can ever be mined. So a "not sent" refund is automatic only with a
// cancellation transaction from the payout wallet, mined after the request, whose nonce covers
// every nonce a payout attempt could have used, with 12 confirmations, seen identically by every
// configured node (ETH_RPC_URL, and ETH_RPC_URL_2 when set). Anything less keeps the money held for
// the owner's explicit review.
// Every configured node (configured() has refused an unusable second one).
function nodeUrls() { return configured() ? [rpcUrl(), secondUrl()].filter(Boolean) : []; }
// Payout wallet nonces on one node: mined (latest), pending (its mempool) and final (as of the block
// MIN confirmations back).
async function walletNonces(url = rpcUrl(), minConf = minConfirmations()) {
  const from = fromAddress();
  const latestHex = await rpcAt(url, 'eth_blockNumber', []), latest = hexNum(latestHex);
  if (latest === null) throw new Error('The node did not return its newest block.');
  const finalBlock = latest - BigInt(Math.max(MIN_CONFIRMATIONS, minConf) - 1);
  const [pending, mined, final] = await Promise.all([
    rpcAt(url, 'eth_getTransactionCount', [from, 'pending']),
    rpcAt(url, 'eth_getTransactionCount', [from, 'latest']),
    rpcAt(url, 'eth_getTransactionCount', [from, '0x' + (finalBlock > 0n ? finalBlock : 0n).toString(16)])
  ]);
  const n = (h) => { const v = hexNum(h); if (v === null) throw new Error('The node did not return the payout wallet\'s transaction count.'); return Number(v); };
  return { pending: n(pending), mined: n(mined), final: n(final), latest: Number(latest) };
}
// The payout wallet as every node sees it. Throws when any node fails (callers keep waiting):
// mined and final are the lowest any node reports, pending the highest, and `agree` says whether
// every node reports the same mined count with nothing waiting to be mined.
async function walletState(urls = nodeUrls(), minConf = minConfirmations()) {
  if (!urls.length) throw new Error('No Ethereum node is configured.');
  const each = [];
  for (const url of urls) each.push(await walletNonces(url, minConf));
  const mined = Math.min(...each.map((n) => n.mined)), pending = Math.max(...each.map((n) => n.pending));
  return { mined, pending, final: Math.min(...each.map((n) => n.final)), latest: Math.min(...each.map((n) => n.latest)), agree: each.every((n) => n.mined === each[0].mined && n.pending === n.mined), nodes: each };
}
// A transaction as the node knows it (null when it does not): sender, recipient, ETH value, input
// data and nonce.
async function txInfo(hash, url = rpcUrl()) {
  const t = await rpcAt(url, 'eth_getTransactionByHash', [hash]);
  if (!t) return null;
  const nonce = hexNum(t.nonce), value = hexNum(t.value || '0x0');
  return { from: String(t.from || '').toLowerCase(), to: t.to ? String(t.to).toLowerCase() : null, value: value === null ? null : value.toString(), input: String(t.input || t.data || '0x').toLowerCase(), nonce: nonce === null ? null : Number(nonce), blockNumber: t.blockNumber ? Number(hexNum(t.blockNumber)) : null };
}
// USDT transfers to the player's address mined since `sinceMs`: from the payout wallet (any amount)
// or exactly the payout amount (from anyone). The search starts `elapsed / 12 s` blocks back plus
// 100 (a block takes at least 12 s), then keeps only blocks mined after `sinceMs`.
async function transfersSince(url, { address, payoutCents, sinceMs, nowMs, latest }) {
  const from = fromAddress(), expected = BigInt(payoutCents) * USDT_UNITS_PER_CENT, found = [];
  const start = Math.max(0, latest - Math.ceil(Math.max(0, nowMs - sinceMs) / 12000) - 100);
  for (let a = start; a <= latest; a += 10000) {
    const b = Math.min(latest, a + 9999);
    const logs = await rpcAt(url, 'eth_getLogs', [{ address: USDT_CONTRACT, topics: [TRANSFER_TOPIC, null, topicFor(address)], fromBlock: '0x' + a.toString(16), toBlock: '0x' + b.toString(16) }]);
    for (const l of logs || []) {
      if (l.removed || (l.topics || []).length !== 3) continue;
      const sender = '0x' + String(l.topics[1]).slice(-40).toLowerCase(), units = hexNum(l.data);
      if (units === null) throw new Error('A transfer amount could not be read.');
      if (sender === from || units === expected) found.push({ txHash: String(l.transactionHash || ''), from: sender, units: units.toString(), blockNumber: String(l.blockNumber || '') });
    }
  }
  const times = new Map(), after = [];
  for (const f of found) {
    if (!times.has(f.blockNumber)) { const b = await rpcAt(url, 'eth_getBlockByNumber', [f.blockNumber, false]); times.set(f.blockNumber, hexNum(b?.timestamp)); }
    const t = times.get(f.blockNumber);
    // A block whose time cannot be read counts, to stay on the safe side.
    if (t === null || Number(t) * 1000 >= sinceMs) after.push({ txHash: f.txHash, from: f.from, units: f.units, blockNumber: Number(hexNum(f.blockNumber) ?? -1) });
  }
  return after;
}
// One node's view of a "not sent" request:
//   sent     - USDT went to the player since the withdrawal request: never refund;
//   proven   - the cancellation transaction is final and covers `requiredNonce`;
//   waiting  - the cancellation is not final yet, or the wallet still has transactions pending;
//   unproven - no usable cancellation (missing, not found, wrong sender, too early, nonce too low);
//   error    - the node cannot be trusted right now (not mainnet, behind, incomplete answers).
async function notSentAt(url, { address, payoutCents, sinceMs, requestedAtMs, cancelTxHash, requiredNonce, nowMs }) {
  const from = fromAddress(), minConf = minConfirmations();
  if (!from) return { state: 'error', reason: 'PAYOUT_FROM_ADDRESS is not set.' };
  if (String(await rpcAt(url, 'eth_chainId', [])).toLowerCase() !== MAINNET) return { state: 'error', reason: 'An Ethereum node is not on mainnet.' };
  const nonces = await walletNonces(url, minConf);
  const head = await rpcAt(url, 'eth_getBlockByNumber', ['0x' + nonces.latest.toString(16), false]), headTime = hexNum(head?.timestamp);
  if (headTime === null) return { state: 'error', reason: 'The node\'s answer is incomplete.' };
  if (nowMs - Number(headTime) * 1000 > 3 * 60000) return { state: 'error', reason: 'An Ethereum node is behind (its newest block is more than 3 minutes old).' };
  const found = await transfersSince(url, { address, payoutCents, sinceMs, nowMs, latest: nonces.latest });
  if (found.length) return { state: 'sent', reason: 'USDT already went to the player\'s address since the request (' + found.map((f) => formatUnits(BigInt(f.units)) + ' USDT in ' + f.txHash).join('; ') + '). Record that transaction instead; nothing is refunded.', found, nonces };
  if (!cancelTxHash) return { state: 'unproven', reason: 'No cancellation transaction is recorded. Nothing can be refunded on "not found" alone.', nonces };
  const tx = await txInfo(cancelTxHash, url);
  const receipt = await rpcAt(url, 'eth_getTransactionReceipt', [cancelTxHash]);
  if (!tx || !receipt || !receipt.blockNumber) return { state: tx ? 'waiting' : 'unproven', reason: tx ? 'The cancellation transaction is not mined yet.' : 'This node does not know the cancellation transaction.', nonces };
  // The cancellation procedure: 0 ETH from the payout wallet to itself, no data, succeeded.
  if (tx.from !== from) return { state: 'unproven', invalid: true, reason: 'The cancellation transaction does not come from the payout wallet.', nonces };
  if (tx.to !== from) return { state: 'unproven', invalid: true, reason: 'The cancellation transaction is not sent to the payout wallet itself (it must be 0 ETH from the payout wallet to the payout wallet).', nonces };
  if (tx.value !== '0') return { state: 'unproven', invalid: true, reason: 'The cancellation transaction moves ETH; it must send 0 ETH.', nonces };
  if (tx.input !== '0x') return { state: 'unproven', invalid: true, reason: 'The cancellation transaction carries data (a contract call); it must be a plain 0 ETH transfer.', nonces };
  if (String(receipt.status).toLowerCase() !== '0x1') return { state: 'unproven', invalid: true, reason: 'The cancellation transaction failed on the chain; send it again.', nonces };
  if (tx.nonce === null) return { state: 'error', reason: 'The cancellation transaction\'s nonce could not be read.' };
  const block = await rpcAt(url, 'eth_getBlockByNumber', [receipt.blockNumber, false]), blockTime = hexNum(block?.timestamp), blockNumber = Number(hexNum(receipt.blockNumber));
  if (blockTime === null) return { state: 'error', reason: 'The cancellation block could not be read.' };
  if (Number(blockTime) * 1000 < requestedAtMs) return { state: 'unproven', invalid: true, reason: 'The cancellation transaction was mined before the "not sent" request, so it cannot cancel anything sent before the request.', nonces };
  if (tx.nonce < requiredNonce) return { state: 'unproven', invalid: true, reason: 'The cancellation transaction used nonce ' + tx.nonce + ', but it must use nonce ' + requiredNonce + ' or higher to cover every payout attempt.', nonces };
  const confirmations = nonces.latest - blockNumber + 1;
  if (confirmations < minConf || nonces.final <= tx.nonce) return { state: 'waiting', reason: 'The cancellation is mined; waiting for ' + minConf + ' confirmations (' + Math.max(0, confirmations) + ' so far).', nonces };
  if (nonces.pending > nonces.mined) return { state: 'waiting', reason: 'The payout wallet still has transactions waiting to be mined.', nonces };
  return { state: 'proven', reason: 'Cancellation nonce ' + tx.nonce + ' is final (' + confirmations + ' confirmations): no transaction with nonce ' + tx.nonce + ' or lower can be mined any more.', nonce: tx.nonce, blockNumber, blockHash: String(receipt.blockHash || ''), nonces };
}
// Every configured node must agree. One node that saw a transfer stops the refund; any node that
// cannot confirm the proof (or answers differently) keeps the money held.
async function notSentEvidence(args) {
  const urls = nodeUrls(), answers = [];
  for (const url of urls) {
    try { answers.push(await notSentAt(url, args)); } catch (err) { answers.push({ state: 'error', reason: 'Could not check Ethereum: ' + String(err.message || err).replace(/https?:\/\/\S+/g, '[node]').slice(0, 200) }); }
  }
  // The highest pending nonce any node saw (a transaction may be in only one node's mempool).
  const seen = answers.filter((a) => a.nonces);
  const nonces = seen.length ? { ...seen[0].nonces, pending: Math.max(...seen.map((a) => a.nonces.pending)), mined: Math.min(...seen.map((a) => a.nonces.mined)) } : undefined;
  const out = (a, extra = {}) => ({ ...a, ...extra, nonces, nodes: urls.length });
  const sent = answers.find((a) => a.state === 'sent');
  if (sent) return out(sent);
  const invalid = answers.find((a) => a.invalid);
  if (invalid) return out(invalid);
  if (answers.every((a) => a.state === 'proven')) {
    const same = answers.every((a) => a.blockHash === answers[0].blockHash && a.nonce === answers[0].nonce);
    if (same) return out(answers[0]);
    return out({ state: 'error', reason: 'The Ethereum nodes disagree about the cancellation transaction; nothing is refunded until they agree.' });
  }
  const worst = answers.find((a) => a.state === 'error') || answers.find((a) => a.state === 'unproven') || answers.find((a) => a.state === 'waiting') || answers[0];
  return out(worst, { reason: (urls.length > 1 && answers.some((a) => a.state === 'proven') ? 'The Ethereum nodes disagree: ' : '') + worst.reason });
}
// After a refund: USDT from the payout wallet that still reaches the player's address since the
// withdrawal request, on any node. Nodes that fail are counted, not trusted.
async function transfersAfterRefund({ address, payoutCents, sinceMs, nowMs }) {
  const found = [], errors = [];
  for (const url of nodeUrls()) {
    try {
      const latest = Number(hexNum(await rpcAt(url, 'eth_blockNumber', [])));
      // Only transfers from the payout wallet: a late payout can come only from there.
      for (const f of await transfersSince(url, { address, payoutCents, sinceMs, nowMs, latest })) if (f.from === fromAddress() && !found.some((x) => x.txHash === f.txHash)) found.push(f);
    } catch (err) { errors.push(String(err.message || err).replace(/https?:\/\/\S+/g, '[node]').slice(0, 200)); }
  }
  return { found, errors };
}
// USDT (ERC-20) held by `address`, in units (6 decimals), as of 12 confirmations back: for the
// check of real balances against the books (lib/holdings.js, finance review, October 2026). Every
// configured node must answer on mainnet and the lowest answer counts.
async function usdtBalance(address, urls = nodeUrls(), { fetchImpl = globalThis.fetch } = {}) {
  if (eth.addressProblem(address)) throw new Error('Not a valid Ethereum address.');
  if (!urls.length) throw new Error('No Ethereum node is configured.');
  const data = '0x70a08231' + '0'.repeat(24) + String(address).slice(2).toLowerCase();
  let low = null;
  for (const url of urls) {
    if (String(await rpcAt(url, 'eth_chainId', [], fetchImpl)).toLowerCase() !== MAINNET) throw new Error('An Ethereum node is not on mainnet.');
    const latest = hexNum(await rpcAt(url, 'eth_blockNumber', [], fetchImpl));
    if (latest === null) throw new Error('The node did not return its newest block.');
    const block = latest - BigInt(MIN_CONFIRMATIONS - 1);
    const v = hexNum(await rpcAt(url, 'eth_call', [{ to: USDT_CONTRACT, data }, '0x' + (block > 0n ? block : 0n).toString(16)], fetchImpl));
    if (v === null) throw new Error('The node did not return a USDT balance.');
    if (low === null || v < low) low = v;
  }
  return low;
}
function formatUnits(units) { const s = units.toString().padStart(7, '0'); return s.slice(0, -6) + '.' + s.slice(-6).replace(/0{1,4}$/, ''); }

module.exports = { usdtBalance, configured, ready, setupProblem, fromAddress, minConfirmations, MIN_CONFIRMATIONS, fetchEvidence, check, nodeUrls, walletNonces, walletState, txInfo, notSentEvidence, transfersAfterRefund, USDT_CONTRACT, TRANSFER_TOPIC, topicFor };
