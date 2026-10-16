'use strict';
// The signer's own view of the chains (its own endpoints, SIGNER_ETH_RPC_URL and SIGNER_BTC_API_URL,
// ideally from a different provider than the website's): nonces, coins, balances and fee levels it
// needs to build a payout, and the outcome of what it signed. Nothing here is trusted from the
// website. Endpoint addresses can hold API keys, so they never appear in errors or logs.
const scrub = (e) => String(e?.message || e).replace(/https?:\/\/\S+/g, '[endpoint]').slice(0, 200);
const hexNum = (h) => (typeof h === 'string' && /^0x[0-9a-f]+$/i.test(h) ? BigInt(h) : null);

async function fetchWithTimeout(url, opts = {}, ms = 10000) {
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), ms);
  try { return await fetch(url, { ...opts, signal: ctl.signal }); } catch (e) { throw new Error(e.name === 'AbortError' ? 'no answer within ' + Math.round(ms / 1000) + ' s' : scrub(e)); } finally { clearTimeout(timer); }
}

class EthChain {
  constructor(c) { this.c = c; this.id = 0; }
  async rpc(method, params) {
    const res = await fetchWithTimeout(this.c.rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++this.id, method, params }) });
    if (!res.ok) throw new Error('the Ethereum node answered HTTP ' + res.status);
    const body = await res.json();
    if (body.error) { const e = new Error('the Ethereum node refused ' + method + ': ' + String(body.error.message || body.error.code).slice(0, 160)); e.rpcMessage = String(body.error.message || ''); throw e; }
    return body.result;
  }
  async check() {
    const id = hexNum(await this.rpc('eth_chainId', []));
    if (id === null || id !== this.c.chainId) throw new Error('the Ethereum node is on chain ' + String(id) + ', not ' + String(this.c.chainId));
    if (id === 1n) throw new Error('mainnet is refused by this build');
  }
  async nonce(address, tag = 'latest') { const v = hexNum(await this.rpc('eth_getTransactionCount', [address, tag])); if (v === null) throw new Error('no transaction count'); return Number(v); }
  async ethBalance(address) { const v = hexNum(await this.rpc('eth_getBalance', [address, 'latest'])); if (v === null) throw new Error('no ETH balance'); return v; }
  async tokenBalance(address) {
    const data = '0x70a08231' + '0'.repeat(24) + address.slice(2).toLowerCase();
    const v = hexNum(await this.rpc('eth_call', [{ to: this.c.contract, data }, 'latest']));
    if (v === null) throw new Error('no token balance');
    return v;
  }
  async fees() {
    const block = await this.rpc('eth_getBlockByNumber', ['latest', false]);
    const base = hexNum(block?.baseFeePerGas);
    if (base === null) throw new Error('the node gave no base fee (EIP-1559)');
    let tip = 1000000000n;
    try { const t = hexNum(await this.rpc('eth_maxPriorityFeePerGas', [])); if (t !== null) tip = t; } catch {}
    return { base, tip };
  }
  async estimateGas(tx) { const v = hexNum(await this.rpc('eth_estimateGas', [tx])); if (v === null) throw new Error('no gas estimate'); return v; }
  async blockNumber() { const v = hexNum(await this.rpc('eth_blockNumber', [])); if (v === null) throw new Error('no block number'); return Number(v); }
  receipt(hash) { return this.rpc('eth_getTransactionReceipt', [hash]); }
  tx(hash) { return this.rpc('eth_getTransactionByHash', [hash]); }
  send(raw) { return this.rpc('eth_sendRawTransaction', [raw]); }
}

class BtcChain {
  constructor(c, net) { this.c = c; this.net = net; }
  async get(path, { text = false, allow404 = false } = {}) {
    const res = await fetchWithTimeout(this.c.apiUrl + path, { headers: { Accept: text ? 'text/plain' : 'application/json' } });
    if (allow404 && res.status === 404) return null;
    if (!res.ok) throw new Error('the Bitcoin API answered HTTP ' + res.status);
    return text ? (await res.text()).trim() : res.json();
  }
  async tip() { const n = Number(await this.get('/blocks/tip/height', { text: true })); if (!Number.isInteger(n) || n < 0) throw new Error('no block height'); return n; }
  async utxos(address) { const list = await this.get('/address/' + address + '/utxo'); if (!Array.isArray(list)) throw new Error('no coin list'); return list; }
  tx(txid) { return this.get('/tx/' + txid, { allow404: true }); }
  outspend(txid, vout) { return this.get('/tx/' + txid + '/outspend/' + vout); }
  // sat/vB for confirmation within about 3 blocks; at least 1 (test networks often report nothing).
  async feeRate() {
    let rate = 1;
    try { const e = await this.get('/fee-estimates'); const v = Number(e?.['3'] ?? e?.['2'] ?? e?.['6']); if (Number.isFinite(v) && v > rate) rate = v; } catch {}
    return Math.ceil(rate);
  }
}

// The BTC price in cents from two or more public sources that must agree within 1%. Read by the
// signer itself, so a website that sends too many satoshis for its dollars is refused.
const PRICE = {
  coinbase: { url: 'https://api.coinbase.com/v2/prices/BTC-USD/spot', read: (j) => j?.data?.currency === 'USD' && j.data.amount },
  kraken: { url: 'https://api.kraken.com/0/public/Ticker?pair=XBTUSD', read: (j) => !(j?.error || []).length && Object.values(j?.result || {})[0]?.c?.[0] },
  bitstamp: { url: 'https://www.bitstamp.net/api/v2/ticker/btcusd/', read: (j) => j?.last }
};
let lastPrice = null;
async function btcPriceCents(cfg, nowMs = Date.now()) {
  if (lastPrice && nowMs - lastPrice.at < 120000 && nowMs >= lastPrice.at) return lastPrice.cents;
  const got = [];
  for (const name of cfg.priceSources) {
    const src = PRICE[name];
    if (!src) throw new Error('unknown price source ' + name);
    const res = await fetchWithTimeout(cfg.priceTestBase ? cfg.priceTestBase + '/' + name : src.url, {}, 8000);
    if (!res.ok) throw new Error(name + ' price answered HTTP ' + res.status);
    const v = Number(src.read(await res.json()));
    if (!(v > 1000 && v < 100000000)) throw new Error(name + ' gave no usable BTC price');
    got.push(Math.round(v * 100));
  }
  const lo = Math.min(...got), hi = Math.max(...got);
  if ((hi - lo) * 100 > lo) throw new Error('the BTC price sources disagree by more than 1%');
  lastPrice = { cents: Math.round(got.reduce((a, b) => a + b, 0) / got.length), at: nowMs };
  return lastPrice.cents;
}
function resetPriceCache() { lastPrice = null; }

module.exports = { EthChain, BtcChain, btcPriceCents, resetPriceCache, scrub, hexNum, fetchWithTimeout };
