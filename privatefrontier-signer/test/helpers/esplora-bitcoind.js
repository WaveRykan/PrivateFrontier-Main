'use strict';
// A small Esplora-shaped REST adapter over a real bitcoind (-regtest -txindex) for test/nodes.js:
// the signer talks to it exactly as it would to mempool.space or blockstream.info, and every
// transaction it signs is validated by Bitcoin Core itself (scripts, signatures, standardness,
// replacement rules).
const http = require('http');

const TYPE = { witness_v0_keyhash: 'v0_p2wpkh', witness_v0_scripthash: 'v0_p2wsh', witness_v1_taproot: 'v1_p2tr', pubkeyhash: 'p2pkh', scripthash: 'p2sh', nulldata: 'op_return' };
const sats = (btc) => Math.round(Number(btc) * 1e8);

function adapter(rpc) {
  const status = async (t) => {
    if (!t.blockhash) return { confirmed: false };
    const h = await rpc('getblockheader', [t.blockhash]);
    return { confirmed: true, block_height: h.height, block_hash: t.blockhash, block_time: h.time };
  };
  const tx = async (id) => {
    let t;
    try { t = await rpc('getrawtransaction', [id, 2]); } catch { return null; }
    return {
      txid: t.txid, fee: t.fee !== undefined ? sats(t.fee) : undefined, size: t.size, weight: t.weight,
      vin: t.vin.map((i) => ({ txid: i.txid, vout: i.vout, sequence: i.sequence, prevout: i.prevout ? { scriptpubkey_address: i.prevout.scriptPubKey.address, scriptpubkey_type: TYPE[i.prevout.scriptPubKey.type] || i.prevout.scriptPubKey.type, value: sats(i.prevout.value) } : null })),
      vout: t.vout.map((o) => ({ scriptpubkey_address: o.scriptPubKey.address, scriptpubkey_type: TYPE[o.scriptPubKey.type] || o.scriptPubKey.type, value: sats(o.value) })),
      status: await status(t)
    };
  };
  const outspend = async (id, vout) => {
    const out = await rpc('gettxout', [id, vout, true]);
    if (out) return { spent: false };
    for (const m of await rpc('getrawmempool', [])) { const t = await rpc('getrawtransaction', [m, 1]); if (t.vin.some((i) => i.txid === id && i.vout === vout)) return { spent: true, txid: t.txid, status: { confirmed: false } }; }
    const tip = await rpc('getblockcount', []);
    for (let h = tip; h >= Math.max(0, tip - 300); h--) {
      const b = await rpc('getblock', [await rpc('getblockhash', [h]), 2]);
      for (const t of b.tx) if (t.vin.some((i) => i.txid === id && i.vout === vout)) return { spent: true, txid: t.txid, status: { confirmed: true, block_height: h, block_hash: b.hash, block_time: b.time } };
    }
    return { spent: false };
  };
  const server = http.createServer((req, res) => {
    const chunks = []; req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const u = new URL(req.url, 'http://x'), p = u.pathname.replace(/^\/btc/, '');
      const json = (s, o) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
      const text = (s, o) => { res.writeHead(s, { 'content-type': 'text/plain' }); res.end(String(o)); };
      let m;
      try {
        if (p === '/blocks/tip/height') return text(200, await rpc('getblockcount', []));
        if (p === '/fee-estimates') return json(200, {});
        if (req.method === 'POST' && p === '/tx') { try { return text(200, await rpc('sendrawtransaction', [Buffer.concat(chunks).toString().trim()])); } catch (e) { return text(400, 'sendrawtransaction RPC error: ' + e.message); } }
        if ((m = p.match(/^\/tx\/([0-9a-f]{64})$/))) { const t = await tx(m[1]); return t ? json(200, t) : text(404, 'Transaction not found'); }
        if ((m = p.match(/^\/tx\/([0-9a-f]{64})\/outspend\/(\d+)$/))) return json(200, await outspend(m[1], Number(m[2])));
        if ((m = p.match(/^\/address\/([a-zA-Z0-9]+)\/utxo$/))) {
          const r = await rpc('scantxoutset', ['start', ['addr(' + m[1] + ')']]);
          const out = [];
          for (const x of r.unspents) { const hash = await rpc('getblockhash', [x.height]); const h = await rpc('getblockheader', [hash]); out.push({ txid: x.txid, vout: x.vout, value: sats(x.amount), status: { confirmed: true, block_height: x.height, block_hash: hash, block_time: h.time } }); }
          return json(200, out);
        }
        text(404, 'not found');
      } catch (e) { text(500, e.message); }
    });
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, url: 'http://127.0.0.1:' + server.address().port + '/btc' })));
}

module.exports = { adapter, TYPE, sats };
