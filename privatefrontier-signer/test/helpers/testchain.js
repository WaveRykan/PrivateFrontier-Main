'use strict';
// A local stand-in for a Bitcoin test network (Esplora REST API) and an Ethereum test network
// (JSON-RPC) with a 6-decimal test USDT token. Fake coins only; nothing leaves this machine.
//
// It is strict where it matters for payouts, with its own code (not the signer's):
//   Bitcoin   every input must be an unspent P2WPKH coin whose witness signature verifies (BIP 143
//             digest computed here, low-S DER); outputs never exceed inputs; a replacement (RBF)
//             must signal it and pay a higher fee and fee rate; a spent coin cannot be spent again.
//   Ethereum  type-2 transactions only, sender recovered from the signature, chain id and nonce
//             checked, replacements need +10% fees, the token moves only on success (a frozen
//             address reverts with status 0), Transfer logs, receipts and confirmations.
// Used by the signer's own tests and the website's automatic payout tests. Test knobs: fund(),
// mine(), setAutomine(), freeze(), mint(), fail(), and so on.
const http = require('http');
const crypto = require('crypto');
const { secp256k1 } = require('@noble/curves/secp256k1');
const { keccak_256 } = require('@noble/hashes/sha3');
const { ripemd160 } = require('@noble/hashes/legacy');

const sha256 = (b) => crypto.createHash('sha256').update(b).digest();
const dsha = (b) => sha256(sha256(b));
const h160 = (b) => Buffer.from(ripemd160(sha256(b)));
const keccak = (b) => Buffer.from(keccak_256(Uint8Array.from(b)));

// ---------------- Bitcoin ----------------
const CHARSET = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
function polymod(v) { const G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3]; let c = 1; for (const x of v) { const b = c >>> 25; c = ((c & 0x1ffffff) << 5) ^ x; for (let i = 0; i < 5; i++) if ((b >>> i) & 1) c ^= G[i]; } return c >>> 0; }
const hrpx = (h) => [...h].map((c) => c.charCodeAt(0) >> 5).concat([0], [...h].map((c) => c.charCodeAt(0) & 31));
function bits(data, f, t) { let a = 0, b = 0; const o = []; for (const v of data) { a = (a << f) | v; b += f; while (b >= t) { b -= t; o.push((a >> b) & ((1 << t) - 1)); } } if (b) o.push((a << (t - b)) & ((1 << t) - 1)); return o; }
function bech(hrp, ver, prog) { const d = [ver, ...bits([...prog], 8, 5)]; const m = polymod(hrpx(hrp).concat(d, [0, 0, 0, 0, 0, 0])) ^ (ver ? 0x2bc830a3 : 1); return hrp + '1' + d.concat([0, 1, 2, 3, 4, 5].map((i) => (m >>> (5 * (5 - i))) & 31)).map((x) => CHARSET[x]).join(''); }
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58check(payload) { const full = Buffer.concat([payload, dsha(payload).subarray(0, 4)]); let n = BigInt('0x' + full.toString('hex')), s = ''; while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; } for (const b of full) { if (b) break; s = '1' + s; } return s; }
function scriptAddress(script, hrp) {
  const s = Buffer.from(script);
  if (s.length === 22 && s[0] === 0 && s[1] === 20) return { address: bech(hrp, 0, s.subarray(2)), type: 'v0_p2wpkh' };
  if (s.length === 34 && s[0] === 0 && s[1] === 32) return { address: bech(hrp, 0, s.subarray(2)), type: 'v0_p2wsh' };
  if (s.length === 34 && s[0] === 0x51 && s[1] === 32) return { address: bech(hrp, 1, s.subarray(2)), type: 'v1_p2tr' };
  if (s.length === 25 && s[0] === 0x76 && s[1] === 0xa9 && s[23] === 0x88 && s[24] === 0xac) return { address: b58check(Buffer.concat([Buffer.from([0x6f]), s.subarray(3, 23)])), type: 'p2pkh' };
  if (s.length === 23 && s[0] === 0xa9 && s[22] === 0x87) return { address: b58check(Buffer.concat([Buffer.from([0xc4]), s.subarray(2, 22)])), type: 'p2sh' };
  if (s[0] === 0x6a) return { address: null, type: 'op_return' };
  return { address: null, type: 'unknown' };
}
function readTx(raw) {
  let p = 0; const b = raw;
  const u32 = () => { const v = b.readUInt32LE(p); p += 4; return v; };
  const u64 = () => { const v = Number(b.readBigUInt64LE(p)); p += 8; return v; };
  const vi = () => { const f = b[p++]; if (f < 0xfd) return f; if (f === 0xfd) { const v = b.readUInt16LE(p); p += 2; return v; } const v = b.readUInt32LE(p); p += 4; return v; };
  const bytes = (n) => { const v = b.subarray(p, p + n); p += n; return Buffer.from(v); };
  const version = u32();
  let segwit = false;
  if (b[p] === 0 && b[p + 1] === 1) { segwit = true; p += 2; }
  const nin = vi(), inputs = [];
  for (let i = 0; i < nin; i++) { const txid = Buffer.from(bytes(32)).reverse().toString('hex'); const vout = u32(); const sl = vi(); const scriptSig = bytes(sl); inputs.push({ txid, vout, scriptSig, sequence: u32() }); }
  const nout = vi(), outputs = [];
  for (let i = 0; i < nout; i++) { const value = u64(); const sl = vi(); outputs.push({ value, script: bytes(sl) }); }
  const witnesses = [];
  if (segwit) for (let i = 0; i < nin; i++) { const n = vi(), items = []; for (let j = 0; j < n; j++) items.push(bytes(vi())); witnesses.push(items); }
  const locktime = u32();
  if (p !== b.length) throw new Error('trailing bytes');
  return { version, inputs, outputs, witnesses, locktime, segwit };
}
function legacyBytes(tx) {
  const w = []; const u32 = (n) => { const x = Buffer.alloc(4); x.writeUInt32LE(n >>> 0); return x; }; const u64 = (n) => { const x = Buffer.alloc(8); x.writeBigUInt64LE(BigInt(n)); return x; };
  const vi = (n) => (n < 0xfd ? Buffer.from([n]) : (() => { const x = Buffer.alloc(3); x[0] = 0xfd; x.writeUInt16LE(n, 1); return x; })());
  w.push(u32(tx.version), vi(tx.inputs.length));
  for (const i of tx.inputs) w.push(Buffer.from(i.txid, 'hex').reverse(), u32(i.vout), vi(i.scriptSig.length), i.scriptSig, u32(i.sequence));
  w.push(vi(tx.outputs.length));
  for (const o of tx.outputs) w.push(u64(o.value), vi(o.script.length), o.script);
  w.push(u32(tx.locktime));
  return { buf: Buffer.concat(w), u32, u64, vi };
}
function bip143(tx, i, pkh, value) {
  const { u32, u64, vi } = legacyBytes(tx);
  const op = (x) => Buffer.concat([Buffer.from(x.txid, 'hex').reverse(), u32(x.vout)]);
  const pre = Buffer.concat([u32(tx.version), dsha(Buffer.concat(tx.inputs.map(op))), dsha(Buffer.concat(tx.inputs.map((x) => u32(x.sequence)))), op(tx.inputs[i]), Buffer.from([0x19, 0x76, 0xa9, 0x14]), pkh, Buffer.from([0x88, 0xac]), u64(value), u32(tx.inputs[i].sequence), dsha(Buffer.concat(tx.outputs.map((o) => Buffer.concat([u64(o.value), vi(o.script.length), o.script])))), u32(tx.locktime), u32(1)]);
  return dsha(pre);
}

class Bitcoin {
  constructor({ hrp = 'bcrt', startHeight = 300, feeEstimates = {} } = {}) {
    Object.assign(this, { hrp, height: startHeight, feeEstimates, coins: new Map(), txs: new Map(), mempool: new Set(), down: false, blockTime: Math.floor(Date.now() / 1000), blocks: new Map() });
  }
  key(t, v) { return t + ':' + v; }
  // A confirmed coin to `script` (a coinbase-like transaction made here).
  fund(address, value, scriptHex) {
    const txid = crypto.randomBytes(32).toString('hex');
    const script = Buffer.from(scriptHex, 'hex');
    this.mine(1);
    this.txs.set(txid, { txid, vin: [], vout: [{ value, script }], height: this.height, fee: 0, vsize: 100, time: this.blockTime });
    this.coins.set(this.key(txid, 0), { value, script, txid, vout: 0 });
    return txid;
  }
  mine(n = 1) {
    for (let k = 0; k < n; k++) {
      this.height++; this.blockTime += 600; const hash = crypto.randomBytes(32).toString('hex'); this.blocks.set(this.height, hash);
      for (const id of this.mempool) { const t = this.txs.get(id); t.height = this.height; t.time = this.blockTime; }
      this.mempool.clear();
    }
  }
  status(t) { return t.height ? { confirmed: true, block_height: t.height, block_hash: this.blocks.get(t.height) || '00'.repeat(32), block_time: t.time } : { confirmed: false }; }
  esplora(t) {
    return {
      txid: t.txid, version: 2, locktime: 0, fee: t.fee, weight: t.vsize * 4, size: t.vsize,
      vin: t.vin.map((i) => ({ txid: i.txid, vout: i.vout, sequence: i.sequence, prevout: { scriptpubkey: i.prev.script.toString('hex'), scriptpubkey_address: scriptAddress(i.prev.script, this.hrp).address, scriptpubkey_type: scriptAddress(i.prev.script, this.hrp).type, value: i.prev.value } })),
      vout: t.vout.map((o) => ({ scriptpubkey: o.script.toString('hex'), scriptpubkey_address: scriptAddress(o.script, this.hrp).address || undefined, scriptpubkey_type: scriptAddress(o.script, this.hrp).type, value: o.value })),
      status: this.status(t)
    };
  }
  // Accepts a raw transaction or throws with the reason a node would give.
  submit(hex) {
    const raw = Buffer.from(String(hex).trim(), 'hex');
    const tx = readTx(raw);
    const txid = dsha(legacyBytes(tx).buf).reverse().toString('hex');
    if (this.txs.has(txid)) return txid; // already known: same answer as a node's "already in mempool"
    if (!tx.segwit) throw new Error('only SegWit transactions are expected from the payout wallet');
    const weight = legacyBytes(tx).buf.length * 3 + raw.length, vsize = Math.ceil(weight / 4);
    let inSum = 0; const conflicts = new Set(); const prevs = [];
    tx.inputs.forEach((inp, i) => {
      const coin = this.coins.get(this.key(inp.txid, inp.vout));
      if (!coin) throw new Error('bad-txns-inputs-missingorspent');
      if (coin.spentBy) { const by = this.txs.get(coin.spentBy); if (by.height) throw new Error('bad-txns-inputs-missingorspent'); conflicts.add(coin.spentBy); }
      const s = coin.script;
      if (!(s.length === 22 && s[0] === 0 && s[1] === 20)) throw new Error('only P2WPKH coins are spendable here');
      if (inp.scriptSig.length) throw new Error('non-empty scriptSig on a segwit input');
      const w = tx.witnesses[i];
      if (!w || w.length !== 2 || w[1].length !== 33) throw new Error('bad witness');
      if (!h160(w[1]).equals(s.subarray(2))) throw new Error('witness public key does not match the coin');
      const sigder = w[0].subarray(0, -1), hashType = w[0][w[0].length - 1];
      if (hashType !== 1) throw new Error('only SIGHASH_ALL expected');
      let sig; try { sig = secp256k1.Signature.fromDER(sigder); } catch { throw new Error('non-canonical DER signature'); }
      if (sig.hasHighS()) throw new Error('non-mandatory-script-verify-flag (Non-canonical signature: S value is unnecessarily high)');
      const digest = bip143(tx, i, s.subarray(2), coin.value);
      if (!secp256k1.verify(sig.toCompactRawBytes(), digest, w[1], { lowS: true })) throw new Error('mandatory-script-verify-flag-failed (Signature must be zero for failed CHECK(MULTI)SIG operation)');
      inSum += coin.value; prevs.push(coin);
    });
    const outSum = tx.outputs.reduce((a, o) => a + o.value, 0);
    if (outSum > inSum) throw new Error('bad-txns-in-belowout');
    const fee = inSum - outSum;
    if (fee < vsize) throw new Error('min relay fee not met');
    if (tx.outputs.some((o) => o.value < 294 && o.script[0] !== 0x6a)) throw new Error('dust');
    for (const c of conflicts) {
      const old = this.txs.get(c);
      if (!old.vin.some((i) => i.sequence < 0xfffffffe)) throw new Error('txn-mempool-conflict');
      if (fee < old.fee + vsize || fee / vsize <= old.fee / old.vsize) throw new Error('insufficient fee (replacement)');
    }
    for (const c of conflicts) this.evict(c);
    const rec = { txid, vin: tx.inputs.map((inp, i) => ({ txid: inp.txid, vout: inp.vout, sequence: inp.sequence, prev: prevs[i] })), vout: tx.outputs, fee, vsize, height: null, raw: raw.toString('hex') };
    this.txs.set(txid, rec); this.mempool.add(txid);
    tx.inputs.forEach((inp) => { this.coins.get(this.key(inp.txid, inp.vout)).spentBy = txid; });
    tx.outputs.forEach((o, v) => this.coins.set(this.key(txid, v), { value: o.value, script: o.script, txid, vout: v }));
    return txid;
  }
  evict(id) {
    const t = this.txs.get(id); if (!t || t.height) return;
    for (const i of t.vin) { const c = this.coins.get(this.key(i.txid, i.vout)); if (c && c.spentBy === id) delete c.spentBy; }
    t.vout.forEach((_, v) => { const c = this.coins.get(this.key(id, v)); if (c?.spentBy) this.evict(c.spentBy); this.coins.delete(this.key(id, v)); });
    this.txs.delete(id); this.mempool.delete(id);
  }
  // Drops a mempool transaction, as a node does after a while (it can be broadcast again).
  drop(id) { this.evict(id); }
  addressTxs(address) {
    const out = [];
    for (const t of this.txs.values()) {
      const touches = t.vout.some((o) => scriptAddress(o.script, this.hrp).address === address) || t.vin.some((i) => scriptAddress(i.prev.script, this.hrp).address === address);
      if (touches) out.push(t);
    }
    return out.sort((a, b) => (b.height || 1e9) - (a.height || 1e9));
  }
  handle(method, path, body) {
    if (this.down) return [503, 'down'];
    let m;
    if (method === 'GET' && path === '/blocks/tip/height') return [200, String(this.height), true];
    if (method === 'GET' && path === '/fee-estimates') return [200, this.feeEstimates];
    if (method === 'POST' && path === '/tx') { try { return [200, this.submit(body), true]; } catch (e) { return [400, 'sendrawtransaction RPC error: ' + e.message, true]; } }
    if ((m = path.match(/^\/tx\/([0-9a-f]{64})$/))) { const t = this.txs.get(m[1]); return t ? [200, this.esplora(t)] : [404, 'Transaction not found', true]; }
    if ((m = path.match(/^\/tx\/([0-9a-f]{64})\/status$/))) { const t = this.txs.get(m[1]); return t ? [200, this.status(t)] : [404, 'not found', true]; }
    if ((m = path.match(/^\/tx\/([0-9a-f]{64})\/outspend\/(\d+)$/))) { const c = this.coins.get(this.key(m[1], Number(m[2]))); if (!c || !c.spentBy) return [200, { spent: false }]; const t = this.txs.get(c.spentBy); return [200, { spent: true, txid: t.txid, vin: t.vin.findIndex((i) => i.txid === m[1] && i.vout === Number(m[2])), status: this.status(t) }]; }
    if ((m = path.match(/^\/address\/([a-zA-Z0-9]+)\/utxo$/))) { const out = []; for (const c of this.coins.values()) if (!c.spentBy && scriptAddress(c.script, this.hrp).address === m[1]) out.push({ txid: c.txid, vout: c.vout, value: c.value, status: this.status(this.txs.get(c.txid)) }); return [200, out]; }
    if ((m = path.match(/^\/address\/([a-zA-Z0-9]+)\/txs$/))) return [200, this.addressTxs(m[1]).slice(0, 50).map((t) => this.esplora(t))];
    if ((m = path.match(/^\/address\/([a-zA-Z0-9]+)\/txs\/chain\/([0-9a-f]{64})$/))) { const list = this.addressTxs(m[1]).filter((t) => t.height); const i = list.findIndex((t) => t.txid === m[2]); return [200, list.slice(i + 1, i + 26).map((t) => this.esplora(t))]; }
    return [404, 'not found', true];
  }
}

// ---------------- Ethereum ----------------
function rlpDecode(buf, pos = 0) {
  const b = buf[pos];
  const num = (x) => Number(BigInt('0x' + x.toString('hex')));
  if (b < 0x80) return [buf.subarray(pos, pos + 1), pos + 1];
  if (b < 0xb8) return [buf.subarray(pos + 1, pos + 1 + b - 0x80), pos + 1 + b - 0x80];
  if (b < 0xc0) { const ll = b - 0xb7, l = num(buf.subarray(pos + 1, pos + 1 + ll)); return [buf.subarray(pos + 1 + ll, pos + 1 + ll + l), pos + 1 + ll + l]; }
  let l, s; if (b < 0xf8) { l = b - 0xc0; s = pos + 1; } else { const ll = b - 0xf7; l = num(buf.subarray(pos + 1, pos + 1 + ll)); s = pos + 1 + ll; }
  const out = []; let q = s; while (q < s + l) { const [it, nx] = rlpDecode(buf, q); out.push(it); q = nx; } return [out, s + l];
}
function rlpEncode(x) {
  const pre = (len, off) => (len < 56 ? Buffer.from([off + len]) : (() => { let h = len.toString(16); if (h.length % 2) h = '0' + h; const lb = Buffer.from(h, 'hex'); return Buffer.concat([Buffer.from([off + 55 + lb.length]), lb]); })());
  if (Array.isArray(x)) { const body = Buffer.concat(x.map(rlpEncode)); return Buffer.concat([pre(body.length, 0xc0), body]); }
  const b = Buffer.isBuffer(x) ? x : x === 0n || x === 0 ? Buffer.alloc(0) : Buffer.from((() => { let h = BigInt(x).toString(16); if (h.length % 2) h = '0' + h; return h; })(), 'hex');
  return b.length === 1 && b[0] < 0x80 ? b : Buffer.concat([pre(b.length, 0x80), b]);
}
const big = (b) => (b.length ? BigInt('0x' + b.toString('hex')) : 0n);
const hex = (n) => '0x' + BigInt(n).toString(16);
const TRANSFER_TOPIC = '0x' + keccak(Buffer.from('Transfer(address,address,uint256)')).toString('hex');
const pad32 = (a) => '0x' + '0'.repeat(24) + a.slice(2);

class Ethereum {
  constructor({ chainId = 31337n, contract = '0x' + crypto.randomBytes(20).toString('hex'), baseFee = 1000000000n } = {}) {
    Object.assign(this, { chainId: BigInt(chainId), contract: contract.toLowerCase(), baseFee: BigInt(baseFee), number: 1000, time: Math.floor(Date.now() / 1000), accounts: new Map(), token: new Map(), frozen: new Set(), txs: new Map(), pool: new Map(), automine: true, down: false, blocks: new Map() });
    this.blocks.set(this.number, { hash: '0x' + crypto.randomBytes(32).toString('hex'), time: this.time });
  }
  acct(a) { a = a.toLowerCase(); if (!this.accounts.has(a)) this.accounts.set(a, { nonce: 0, wei: 0n }); return this.accounts.get(a); }
  fundEth(a, wei) { this.acct(a).wei += BigInt(wei); }
  mint(a, units) { this.token.set(a.toLowerCase(), (this.token.get(a.toLowerCase()) || 0n) + BigInt(units)); }
  freeze(a, on = true) { if (on) this.frozen.add(a.toLowerCase()); else this.frozen.delete(a.toLowerCase()); }
  pendingNonce(a) { let n = this.acct(a).nonce; while (this.pool.has(a.toLowerCase() + ':' + n)) n++; return n; }
  decode(rawHex) {
    const raw = Buffer.from(String(rawHex).replace(/^0x/, ''), 'hex');
    if (raw[0] !== 2) throw new Error('only type-2 transactions are expected');
    const [f] = rlpDecode(raw, 1);
    if (f.length !== 12) throw new Error('malformed transaction');
    const t = { chainId: big(f[0]), nonce: Number(big(f[1])), tip: big(f[2]), maxFee: big(f[3]), gas: big(f[4]), to: f[5].length ? '0x' + f[5].toString('hex') : null, value: big(f[6]), data: f[7], yParity: Number(big(f[9])), r: big(f[10]), s: big(f[11]) };
    const digest = keccak(Buffer.concat([Buffer.from([2]), rlpEncode(f.slice(0, 9))]));
    const sig = new secp256k1.Signature(t.r, t.s);
    if (sig.hasHighS()) throw new Error('invalid signature (high s)');
    const pub = sig.addRecoveryBit(t.yParity).recoverPublicKey(digest).toRawBytes(false);
    t.from = '0x' + keccak(Buffer.from(pub).subarray(1)).subarray(12).toString('hex');
    t.hash = '0x' + keccak(raw).toString('hex');
    return t;
  }
  send(rawHex) {
    const t = this.decode(rawHex);
    if (this.txs.has(t.hash)) throw new Error('already known');
    if (t.chainId !== this.chainId) throw new Error('invalid chain id');
    const a = this.acct(t.from);
    if (t.nonce < a.nonce) throw new Error('nonce too low');
    if (t.nonce > this.pendingNonce(t.from)) throw new Error('nonce too high');
    if (t.maxFee < this.baseFee) throw new Error('max fee per gas less than block base fee');
    if (a.wei < t.gas * t.maxFee + t.value) throw new Error('insufficient funds for gas * price + value');
    const k = t.from + ':' + t.nonce, old = this.pool.get(k);
    if (old) { const o = this.txs.get(old); if (t.tip * 10n < o.tip * 11n || t.maxFee * 10n < o.maxFee * 11n) throw new Error('replacement transaction underpriced'); this.txs.delete(old); }
    this.txs.set(t.hash, { ...t, blockNumber: null }); this.pool.set(k, t.hash);
    if (this.automine) this.mine(1);
    return t.hash;
  }
  mine(n = 1) {
    for (let k = 0; k < n; k++) {
      this.number++; this.time += 12; this.blocks.set(this.number, { hash: '0x' + crypto.randomBytes(32).toString('hex'), time: this.time });
      const ready = [...this.pool.entries()].sort((x, y) => x[0].localeCompare(y[0]));
      for (const [key, h] of ready) {
        const t = this.txs.get(h), a = this.acct(t.from);
        if (t.nonce !== a.nonce) continue;
        this.pool.delete(key);
        const price = t.maxFee < this.baseFee + t.tip ? t.maxFee : this.baseFee + t.tip;
        let status = 1, logs = [], used = 21000n;
        if (t.to === this.contract && t.data.length === 68 && t.data.subarray(0, 4).toString('hex') === 'a9059cbb') {
          used = 52000n;
          const to = '0x' + t.data.subarray(16, 36).toString('hex'), units = big(t.data.subarray(36, 68));
          const bal = this.token.get(t.from) || 0n;
          if (this.frozen.has(t.from) || this.frozen.has(to) || bal < units || used > t.gas) status = 0;
          else { this.token.set(t.from, bal - units); this.token.set(to, (this.token.get(to) || 0n) + units); logs = [{ address: this.contract, topics: [TRANSFER_TOPIC, pad32(t.from), pad32(to)], data: '0x' + units.toString(16).padStart(64, '0'), blockNumber: hex(this.number), transactionHash: h, logIndex: '0x0', removed: false }]; }
        } else if (t.to && t.to !== this.contract) { this.acct(t.to).wei += t.value; a.wei -= t.value; }
        a.nonce++; a.wei -= used * price;
        Object.assign(t, { blockNumber: this.number, status, logs, gasUsed: used, price });
      }
    }
  }
  receipt(h) { const t = this.txs.get(h); if (!t || !t.blockNumber) return null; return { transactionHash: h, blockNumber: hex(t.blockNumber), blockHash: this.blocks.get(t.blockNumber).hash, status: t.status ? '0x1' : '0x0', from: t.from, to: t.to, logs: t.logs, gasUsed: hex(t.gasUsed), effectiveGasPrice: hex(t.price) }; }
  rpc(method, p) {
    switch (method) {
      case 'eth_chainId': return hex(this.chainId);
      case 'eth_blockNumber': return hex(this.number);
      case 'eth_getBlockByNumber': { const n = p[0] === 'latest' || p[0] === 'pending' ? this.number : Number(BigInt(p[0])); const b = this.blocks.get(n); return b ? { number: hex(n), hash: b.hash, timestamp: hex(b.time), baseFeePerGas: hex(this.baseFee) } : null; }
      case 'eth_maxPriorityFeePerGas': return hex(1000000000n);
      case 'eth_getTransactionCount': { const a = p[0].toLowerCase(); if (p[1] === 'pending') return hex(this.pendingNonce(a)); if (p[1] === 'latest') return hex(this.acct(a).nonce); const n = Number(BigInt(p[1])); return hex([...this.txs.values()].filter((t) => t.from === a && t.blockNumber && t.blockNumber <= n).length); }
      case 'eth_getBalance': return hex(this.acct(p[0]).wei);
      case 'eth_call': { const d = String(p[0].data); if (p[0].to.toLowerCase() === this.contract && d.startsWith('0x70a08231')) return '0x' + (this.token.get('0x' + d.slice(-40).toLowerCase()) || 0n).toString(16).padStart(64, '0'); throw new Error('execution reverted'); }
      case 'eth_estimateGas': { const d = Buffer.from(String(p[0].data || '0x').slice(2), 'hex'); if (String(p[0].to).toLowerCase() !== this.contract) return hex(21000); const to = '0x' + d.subarray(16, 36).toString('hex'), units = big(d.subarray(36, 68)), from = String(p[0].from).toLowerCase(); if (this.frozen.has(from) || this.frozen.has(to) || (this.token.get(from) || 0n) < units) throw new Error('execution reverted'); return hex(52000); }
      case 'eth_sendRawTransaction': return this.send(p[0]);
      case 'eth_getTransactionReceipt': return this.receipt(p[0]);
      case 'eth_getTransactionByHash': { const t = this.txs.get(p[0]); return t ? { hash: t.hash, from: t.from, to: t.to, nonce: hex(t.nonce), value: hex(t.value), input: '0x' + t.data.toString('hex'), blockNumber: t.blockNumber ? hex(t.blockNumber) : null } : null; }
      case 'eth_getLogs': { const f = p[0], from = Number(BigInt(f.fromBlock)), to = Number(BigInt(f.toBlock)); const out = []; for (const t of this.txs.values()) for (const l of t.logs || []) { const n = Number(BigInt(l.blockNumber)); if (n < from || n > to || l.address !== String(f.address).toLowerCase()) continue; if ((f.topics || []).every((x, i) => x === null || x === undefined || String(l.topics[i]).toLowerCase() === String(x).toLowerCase())) out.push(l); } return out; }
      default: throw new Error('method not supported here: ' + method);
    }
  }
}

// One HTTP server for both: /btc/... is Esplora, /eth is JSON-RPC, /price/<source> answers BTC and
// ETH prices, /sanctions.csv a small sanctions list.
function serve({ bitcoin, ethereum, prices = { btc: 6000000, eth: 300000 }, sanctionsCsv = '' } = {}) {
  const calls = [];
  const server = http.createServer((req, res) => {
    const chunks = []; req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString();
      const u = new URL(req.url, 'http://x'); calls.push(req.method + ' ' + u.pathname);
      const json = (s, o) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
      const text = (s, t) => { res.writeHead(s, { 'content-type': 'text/plain' }); res.end(String(t)); };
      try {
        // /btc/ and /btc2/ are two "providers" reading the same chain (the website needs two).
        const bm = u.pathname.match(/^\/btc2?\//);
        if (bm) { if (bitcoin.down || (bm[0] === '/btc2/' && bitcoin.down2)) return text(503, 'down'); const [s, o, isText] = bitcoin.handle(req.method, u.pathname.slice(bm[0].length - 1), body); return isText ? text(s, o) : json(s, o); }
        // /eth, /eth2 and /eth-signer read the same chain; downPaths takes single "nodes" down.
        if (/^\/eth(2|-signer)?$/.test(u.pathname)) {
          if (ethereum.down || ethereum.downPaths?.has(u.pathname)) return text(503, 'down');
          const r = JSON.parse(body);
          try { return json(200, { jsonrpc: '2.0', id: r.id, result: ethereum.rpc(r.method, r.params || []) }); } catch (e) { return json(200, { jsonrpc: '2.0', id: r.id, error: { code: -32000, message: e.message } }); }
        }
        if (u.pathname.startsWith('/price/')) {
          const name = u.pathname.slice(7), btc = (prices.btc / 100).toFixed(2), ethp = (prices.eth / 100).toFixed(2);
          if (prices.down) return text(503, 'down');
          if (name === 'coinbase') return json(200, { data: { currency: 'USD', amount: btc } });
          if (name === 'kraken') return json(200, { error: [], result: { XXBTZUSD: { c: [btc, '1'] } } });
          if (name === 'bitstamp') return json(200, { last: btc });
          if (name === 'coinbase-eth') return json(200, { data: { currency: 'USD', amount: ethp } });
          if (name === 'kraken-eth') return json(200, { error: [], result: { XETHZUSD: { c: [ethp, '1'] } } });
          return text(404, 'no such price');
        }
        if (u.pathname === '/sanctions.csv') return text(200, sanctionsCsv);
        text(404, 'not found');
      } catch (e) { text(500, e.message); }
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, url: 'http://127.0.0.1:' + server.address().port, calls })));
}
// A sanctions list in the OFAC sdn.csv shape, padded to look like a real download.
function sanctionsCsv(addresses) {
  const rows = addresses.map((a, i) => (36000 + i) + ',"TEST SANCTIONED PARTY ' + i + '","individual","CYBER2","-0-","-0-","-0-","-0-","-0-","-0-","-0-","Digital Currency Address - ' + (a.startsWith('0x') ? 'ETH' : 'XBT') + ' ' + a + '; alt. Digital Currency Address - XBT bcrt1qnotreal' + i + '."');
  return rows.join('\n') + '\n' + '#'.repeat(2000) + '\n';
}

module.exports = { Bitcoin, Ethereum, serve, sanctionsCsv, scriptAddress, bech, b58check, TRANSFER_TOPIC, rlpEncode };
