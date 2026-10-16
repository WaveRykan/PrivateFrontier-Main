'use strict';
// Signing payouts, exactly once per withdrawal.
//
// The rule that makes double payments impossible: every withdrawal gets ONE slot before anything is
// signed, saved to disk first:
//   USDT (Ethereum)  one nonce of the payout wallet;
//   Bitcoin          one set of the payout wallet's coins.
// Every transaction ever signed for that withdrawal (the payout, fee bumps, a cancellation) uses the
// same slot, and no other withdrawal can use it. Two transactions with the same nonce, or spending
// the same coin, can never both be confirmed, so at most one of them pays. Asking again for the same
// withdrawal (a retry after a timeout, a crash, a second worker) returns the transaction already
// signed; asking with different details is refused as a conflict.
//
// A slot is released only when the signer itself sees, on its own node, that one of its
// transactions is confirmed (12 confirmations for USDT, 3 for Bitcoin, or more if configured).
// Anything it does not recognise in the wallet (a nonce used by an unknown transaction, a coin spent
// elsewhere, a wallet balance moving unexpectedly) stops the signer.
const btc = require('./btc');
const eth = require('./eth');
const ecdsa = require('./ecdsa');
const policy = require('./policy');
const chainLib = require('./chain');

const GWEI = 1000000000n;
const BUMP_MIN_GAP_MS = 10 * 60000;
const MAX_ATTEMPTS = 6;

class Refusal extends Error { constructor(code, message, extra = {}) { super(message); this.code = code; Object.assign(this, extra); } }

class Payouts {
  constructor({ cfg, store, keys, chains, sanctions, totp, now = () => Date.now() }) {
    Object.assign(this, { cfg, store, keys, chains, sanctions, totp, now });
    this.wallets = {};
  }
  get state() { return this.store.state; }
  async init() {
    for (const chain of Object.keys(this.cfg.chains)) {
      const pub = await this.keys.publicKey(chain);
      const address = chain === 'eth' ? eth.addressOf(pub) : btc.p2wpkhAddress(pub, this.cfg.network.btc);
      const expected = this.cfg.chains[chain].expectedAddress;
      if (expected && expected !== address.toLowerCase()) throw new Error('The ' + chain + ' key belongs to ' + address + ', not the configured ' + expected + '. Refusing to start.');
      this.wallets[chain] = { publicKey: pub, address };
    }
  }
  // Crash tests (local regtest only): the process dies at this point, as a power cut would.
  crashPoint(name) { if (this.cfg.network.name === 'regtest' && process.env.SIGNER_TEST_CRASH === name) { this.store.log('test_crash', { at: name }); process.exit(75); } }
  ownAddresses() { return Object.values(this.wallets).map((w) => w.address); }
  stop(reason, by = 'website') {
    if (!this.state.stopped) { this.state.stopped = { at: new Date(this.now()).toISOString(), reason: String(reason || 'stopped').slice(0, 200), by }; this.store.save(); this.store.log('stopped', { reason: this.state.stopped.reason, by }); }
    return this.state.stopped;
  }
  anomaly(reason, detail = {}) {
    this.state.anomalies = [...(this.state.anomalies || []), { at: new Date(this.now()).toISOString(), reason, ...detail }].slice(-50);
    this.stop('anomaly: ' + reason, 'signer');
    this.store.log('anomaly', { reason, ...detail });
  }
  // The owner's approval code: single use, at most 5 wrong codes in 15 minutes.
  approve(code, nowMs) {
    const recent = (this.state.codeFailures || []).filter((t) => nowMs - t < 15 * 60000);
    if (recent.length >= 5) throw new Refusal('approval_locked', 'Too many wrong approval codes; try again in 15 minutes.');
    const step = this.totp.verify(this.cfg.totpSecret, code, nowMs, 2);
    if (step === null || (this.state.usedCodes || []).includes(step)) {
      this.state.codeFailures = [...recent, nowMs]; this.store.save();
      throw new Refusal('approval_invalid', step === null ? 'The approval code is wrong or expired.' : 'That approval code was already used.');
    }
    this.state.usedCodes = [...(this.state.usedCodes || []), step].slice(-100);
    return step;
  }
  register({ userRef, chain, address }) {
    if (!policy.REF.test(String(userRef || '')) || !this.cfg.chains[chain]) throw new Refusal('bad_request', 'userRef or chain is not valid');
    let to; try { to = policy.normalizeAddress(this.cfg, chain, address); } catch (e) { throw new Refusal('bad_request', 'the address is not usable: ' + e.message); }
    const key = policy.addrKey(chain, to), at = new Date(this.now()).toISOString();
    const rec = this.state.addresses[key] || { firstSeenAt: at, users: {} };
    if (!rec.users[userRef]) { rec.users[userRef] = at; this.state.addresses[key] = rec; this.store.save(); this.store.log('address_registered', { chain, userRef, address: to }); }
    return { address: to, firstSeenAt: rec.users[userRef], sharedWith: Object.keys(rec.users).length - 1 };
  }
  view(p) {
    const last = p.attempts[p.attempts.length - 1];
    return { withdrawalId: p.withdrawalId, chain: p.chain, state: p.state, to: p.to, payoutCents: p.payoutCents, sats: p.sats ?? null, units: p.units ?? null, slot: p.slot, approvedBy: p.approvedBy, attempts: p.attempts.map((a) => ({ kind: a.kind, txid: a.txid, raw: a.raw, fee: a.fee, at: a.at })), latest: last ? { kind: last.kind, txid: last.txid, raw: last.raw } : null, outcome: p.outcome || null, from: this.wallets[p.chain].address };
  }

  // ---------------- new payout ----------------
  async create(body, approvalCode) {
    const nowMs = this.now();
    const req = policy.shape(this.cfg, body);
    if (req.error) throw new Refusal('bad_request', req.error);
    const existing = this.state.payouts[req.withdrawalId];
    if (existing) {
      const same = existing.chain === req.chain && existing.userRef === req.userRef && existing.to === req.to && existing.payoutCents === req.payoutCents && existing.amountCents === req.amountCents && (req.chain !== 'btc' || existing.sats === req.sats);
      if (!same) { this.store.log('conflict', { withdrawalId: req.withdrawalId }); throw new Refusal('conflict', 'This withdrawal was already signed with different details. Nothing new is signed.'); }
      if (!existing.attempts.length) await this.signFirst(existing);
      return this.view(existing);
    }
    let price = null;
    if (req.chain === 'btc') { try { price = await chainLib.btcPriceCents(this.cfg, nowMs); } catch (e) { throw new Refusal('unavailable', 'BTC price: ' + chainLib.scrub(e)); } }
    const verdict = policy.evaluate({ cfg: this.cfg, state: this.state, req, nowMs, ownAddresses: this.ownAddresses(), sanctions: this.sanctions, btcPriceCents: price });
    if (verdict.refuse) { this.store.log('refused', { withdrawalId: req.withdrawalId, code: verdict.code, reason: verdict.refuse }); throw new Refusal(verdict.code, verdict.refuse); }
    let approvedBy = 'auto', approvalStep = null;
    if (verdict.needsApproval.length) {
      if (!approvalCode) throw new Refusal('approval_required', 'The owner\'s approval code is needed: ' + verdict.needsApproval.join('; ') + '.', { reasons: verdict.needsApproval });
      approvalStep = this.approve(approvalCode, nowMs); approvedBy = 'owner';
    }
    // Reserve the slot (saved before anything is signed). If that is refused, nothing was saved with
    // the approval code, so it stays usable.
    let slot;
    try { slot = req.chain === 'eth' ? await this.reserveNonce() : await this.reserveCoins(req); } catch (e) { if (approvalStep !== null) this.state.usedCodes = this.state.usedCodes.filter((x) => x !== approvalStep); throw e; }
    const p = { ...req, valueCents: verdict.valueCents, approvedBy, approvalStep, approvalReasons: verdict.needsApproval, createdAt: new Date(nowMs).toISOString(), slot, attempts: [], state: 'signing' };
    if (req.chain === 'eth') p.units = (BigInt(req.payoutCents) * 10n ** BigInt(this.cfg.chains.eth.decimals - 2)).toString();
    if (price) p.btcPriceCents = price;
    this.state.payouts[req.withdrawalId] = p;
    this.store.save();
    this.store.log('slot_reserved', { withdrawalId: p.withdrawalId, chain: p.chain, slot: p.chain === 'eth' ? { nonce: slot.nonce } : { inputs: slot.inputs.map((i) => i.txid + ':' + i.vout) }, approvedBy });
    this.crashPoint('after-slot');
    await this.signFirst(p);
    this.crashPoint('after-sign');
    return this.view(p);
  }
  async signFirst(p) {
    let a;
    try { a = p.chain === 'eth' ? await this.ethAttempt(p, 'payout') : await this.btcAttempt(p, 'payout'); } catch (e) {
      // Nothing was signed with this slot, so releasing it is safe: no transaction can exist for it.
      // A retry starts over with every check.
      if (e instanceof Refusal && ['funds', 'fees', 'unavailable'].includes(e.code) && !p.attempts.length && this.state.payouts[p.withdrawalId] === p) {
        delete this.state.payouts[p.withdrawalId]; this.store.save();
        this.store.log('slot_released_unsigned', { withdrawalId: p.withdrawalId, code: e.code });
      }
      throw e;
    }
    p.attempts.push(a); p.state = 'signed';
    this.store.save();
    this.store.log('signed', { withdrawalId: p.withdrawalId, kind: a.kind, txid: a.txid, fee: a.fee });
  }

  // ---------------- Ethereum ----------------
  async reserveNonce() {
    const chain = this.chains.eth, from = this.wallets.eth.address;
    try { await chain.check(); } catch (e) { throw new Refusal('unavailable', 'Ethereum node: ' + chainLib.scrub(e)); }
    let latest, pending;
    try { latest = await chain.nonce(from, 'latest'); pending = await chain.nonce(from, 'pending'); } catch (e) { throw new Refusal('unavailable', 'Ethereum node: ' + chainLib.scrub(e)); }
    if (this.state.nextNonce === null || this.state.nextNonce === undefined) { this.state.nextNonce = latest; }
    if (latest > this.state.nextNonce || pending > Math.max(latest, this.state.nextNonce)) { this.anomaly('the USDT payout wallet used a nonce the signer did not sign (wallet ' + latest + '/' + pending + ', expected ' + this.state.nextNonce + ')'); throw new Refusal('stopped', 'Stopped: the payout wallet was used outside the signer.'); }
    if (latest < this.state.nextNonce) throw new Refusal('unavailable', 'The Ethereum node is behind (nonce ' + latest + ', expected ' + this.state.nextNonce + ').');
    return { nonce: this.state.nextNonce };
  }
  async ethFees(minPrev = null) {
    const c = this.cfg.chains.eth;
    let f; try { f = await this.chains.eth.fees(); } catch (e) { throw new Refusal('unavailable', 'Ethereum fees: ' + chainLib.scrub(e)); }
    let tip = f.tip > GWEI ? f.tip : GWEI;
    let maxFee = f.base * 2n + tip;
    if (minPrev) { // a replacement must raise both by at least 10%; we use 25%
      const t2 = (minPrev.tip * 125n + 99n) / 100n, m2 = (minPrev.maxFee * 125n + 99n) / 100n;
      if (tip < t2) tip = t2; if (maxFee < m2) maxFee = m2; if (maxFee < tip) maxFee = tip;
    }
    const cap = BigInt(Math.round(c.maxFeeGwei * 1e9));
    if (maxFee > cap) throw new Refusal('fees', 'Ethereum fees are above the limit (' + (Number(maxFee) / 1e9).toFixed(2) + ' gwei > ' + c.maxFeeGwei + ').');
    return { tip, maxFee };
  }
  async ethAttempt(p, kind) {
    const c = this.cfg.chains.eth, chain = this.chains.eth, from = this.wallets.eth.address;
    const prev = p.attempts.length ? p.attempts[p.attempts.length - 1] : null;
    const fees = await this.ethFees(prev ? { tip: BigInt(prev.tip), maxFee: BigInt(prev.maxFee) } : null);
    let t;
    if (kind === 'cancel') t = { chainId: c.chainId, nonce: BigInt(p.slot.nonce), maxPriorityFeePerGas: fees.tip, maxFeePerGas: fees.maxFee, gas: 21000n, to: from, value: 0n, data: Buffer.alloc(0) };
    else {
      const data = eth.transferData(p.to, p.units);
      let gas;
      if (prev?.gas) gas = BigInt(prev.gas);
      else {
        let est;
        try { est = await chain.estimateGas({ from, to: c.contract, data: '0x' + data.toString('hex') }); } catch (e) { throw new Refusal('funds', 'The USDT transfer would fail (is the payout wallet funded?): ' + chainLib.scrub(e)); }
        gas = (est * 12n + 9n) / 10n;
        if (gas > BigInt(c.maxGas)) throw new Refusal('fees', 'The USDT transfer needs more gas than allowed (' + gas + ').');
      }
      t = { chainId: c.chainId, nonce: BigInt(p.slot.nonce), maxPriorityFeePerGas: fees.tip, maxFeePerGas: fees.maxFee, gas, to: c.contract, value: 0n, data };
      try {
        const units = await chain.tokenBalance(from);
        if (units < BigInt(p.units)) throw new Refusal('funds', 'The USDT payout wallet holds ' + units + ' units; this payout needs ' + p.units + '.');
      } catch (e) { if (e instanceof Refusal) throw e; throw new Refusal('unavailable', 'USDT balance: ' + chainLib.scrub(e)); }
    }
    try {
      const wei = await chain.ethBalance(from);
      if (wei < t.gas * t.maxFeePerGas) throw new Refusal('funds', 'The payout wallet has too little ETH for the network fee.');
    } catch (e) { if (e instanceof Refusal) throw e; throw new Refusal('unavailable', 'ETH balance: ' + chainLib.scrub(e)); }
    const signed = await eth.sign(t, this.wallets.eth.publicKey, (d) => this.keys.sign('eth', d));
    // Check what was signed before it leaves the service.
    const back = eth.decodeSigned(signed.raw);
    const want = kind === 'cancel' ? { to: from, data: '' } : { to: c.contract, data: eth.transferData(p.to, p.units).toString('hex') };
    if (back.from !== from || back.chainId !== c.chainId || back.nonce !== BigInt(p.slot.nonce) || back.to !== want.to || back.data.toString('hex') !== want.data || back.value !== 0n) { this.anomaly('a signed Ethereum transaction did not match what was asked'); throw new Refusal('stopped', 'Stopped: signature self-check failed.'); }
    return { kind, txid: signed.hash, raw: signed.raw, gas: t.gas.toString(), tip: t.maxPriorityFeePerGas.toString(), maxFee: t.maxFeePerGas.toString(), fee: { maxWei: (t.gas * t.maxFeePerGas).toString() }, at: new Date(this.now()).toISOString() };
  }

  // ---------------- Bitcoin ----------------
  async reserveCoins(req) {
    const c = this.cfg.chains.btc, chain = this.chains.btc, from = this.wallets.btc.address;
    let utxos, rate;
    try { utxos = await chain.utxos(from); rate = await chain.feeRate(); } catch (e) { throw new Refusal('unavailable', 'Bitcoin API: ' + chainLib.scrub(e)); }
    if (rate > c.maxFeeRate) throw new Refusal('fees', 'Bitcoin fees are above the limit (' + rate + ' sat/vB > ' + c.maxFeeRate + ').');
    const reserved = new Set(Object.values(this.state.payouts).filter((p) => p.chain === 'btc' && !policy.FINAL.includes(p.state)).flatMap((p) => p.slot.inputs.map((i) => i.txid + ':' + i.vout)));
    const coins = utxos.filter((u) => u?.status?.confirmed && Number.isSafeInteger(u.value) && u.value > 0 && /^[0-9a-f]{64}$/.test(u.txid) && !reserved.has(u.txid + ':' + u.vout)).sort((a, b) => b.value - a.value);
    const toScript = btc.decodeAddress(req.to, this.cfg.network.btc).script, change = btc.p2wpkhScript(this.wallets.btc.publicKey);
    const picked = []; let total = 0;
    for (const u of coins) {
      picked.push({ txid: u.txid, vout: u.vout, value: u.value }); total += u.value;
      const fee = Math.ceil(rate * btc.estimateVsize(picked.length, [toScript, change]));
      if (total >= req.sats + fee) {
        if (picked.length > 20) break;
        return { inputs: picked, feeRate: rate };
      }
    }
    throw new Refusal('funds', 'The Bitcoin payout wallet does not hold enough confirmed coins for this payout and its fee.');
  }
  async btcAttempt(p, kind) {
    const c = this.cfg.chains.btc, pub = this.wallets.btc.publicKey;
    const prev = p.attempts.length ? p.attempts[p.attempts.length - 1] : null;
    let rate = p.slot.feeRate;
    if (prev) {
      let now = 1; try { now = await this.chains.btc.feeRate(); } catch {}
      rate = Math.max(Math.ceil(prev.feeRate * 1.25), now, prev.feeRate + 1);
      if (rate > c.maxFeeRate) throw new Refusal('fees', 'A higher Bitcoin fee would be above the limit (' + rate + ' sat/vB).');
    }
    const inputs = p.slot.inputs.map((i) => ({ ...i, sequence: btc.RBF_SEQUENCE }));
    const total = inputs.reduce((s, i) => s + i.value, 0);
    const own = btc.p2wpkhScript(pub);
    let outputs, fee;
    if (kind === 'cancel') {
      fee = Math.ceil(rate * btc.estimateVsize(inputs.length, [own]));
      if (prev) fee = Math.max(fee, prev.fee.sats + btc.estimateVsize(inputs.length, [own]));
      if (total - fee < btc.DUST) throw new Refusal('fees', 'The coins are too small to cancel this payout.');
      outputs = [{ value: total - fee, script: own }];
    } else {
      const toScript = btc.decodeAddress(p.to, this.cfg.network.btc).script;
      fee = Math.ceil(rate * btc.estimateVsize(inputs.length, [toScript, own]));
      if (prev) fee = Math.max(fee, prev.fee.sats + btc.estimateVsize(inputs.length, [toScript, own]));
      const changeValue = total - p.sats - fee;
      if (changeValue < 0) throw new Refusal('funds', 'The payout\'s coins cannot cover a higher fee.');
      outputs = [{ value: p.sats, script: toScript }];
      if (changeValue >= btc.DUST) outputs.push({ value: changeValue, script: own }); else fee += changeValue;
    }
    if (fee > c.maxFeeSats) throw new Refusal('fees', 'The Bitcoin fee would be ' + fee + ' sats, above the limit of ' + c.maxFeeSats + '.');
    const unsigned = { version: 2, locktime: 0, inputs, outputs };
    const tx = await btc.signAll(unsigned, pub, (d) => this.keys.sign('btc', d), ecdsa.derEncode);
    // Check what was signed before it leaves the service: inputs are the slot's coins, outputs pay
    // exactly the player (or nobody, for a cancellation) plus change to the payout wallet, and every
    // signature verifies.
    const paysPlayer = tx.outputs.filter((o) => !o.script.equals(own)).reduce((s, o) => s + o.value, 0);
    const okShape = tx.inputs.length === p.slot.inputs.length && tx.inputs.every((i, n) => i.txid === p.slot.inputs[n].txid && i.vout === p.slot.inputs[n].vout) && (kind === 'cancel' ? paysPlayer === 0 : paysPlayer === p.sats && tx.outputs.length <= 2) && total - tx.outputs.reduce((s, o) => s + o.value, 0) === fee;
    const okSigs = tx.inputs.every((i, n) => { const der = tx.witnesses[n][0].subarray(0, -1); const sig = ecdsa.fromDer(der); return ecdsa.verify(btc.sighash(unsigned, n, pub), sig, pub); });
    if (!okShape || !okSigs) { this.anomaly('a signed Bitcoin transaction did not match what was asked'); throw new Refusal('stopped', 'Stopped: signature self-check failed.'); }
    const raw = btc.serialize(tx).toString('hex');
    return { kind, txid: btc.txid(tx), raw, feeRate: rate, vsize: btc.vsize(tx), fee: { sats: fee }, at: new Date(this.now()).toISOString() };
  }

  // ---------------- later steps ----------------
  get(id) { const p = this.state.payouts[id]; if (!p) throw new Refusal('not_found', 'No payout is signed for this withdrawal.'); return p; }
  async bump(id) {
    const p = this.get(id), nowMs = this.now();
    if (p.state !== 'signed') throw new Refusal('refused', 'This payout is ' + p.state + '.');
    const last = p.attempts[p.attempts.length - 1];
    if (last.kind === 'cancel') throw new Refusal('refused', 'This payout is being cancelled.');
    if (nowMs - Date.parse(last.at) < BUMP_MIN_GAP_MS) throw new Refusal('refused', 'A fee bump is allowed 10 minutes after the last transaction.');
    if (p.attempts.length >= MAX_ATTEMPTS) throw new Refusal('refused', 'Too many fee bumps; the owner decides.');
    if (this.state.stopped || this.cfg.forcedStop) throw new Refusal('stopped', 'stopped');
    const a = p.chain === 'eth' ? await this.ethAttempt(p, 'bump') : await this.btcAttempt(p, 'bump');
    p.attempts.push(a); this.store.save();
    this.store.log('bumped', { withdrawalId: id, txid: a.txid, fee: a.fee });
    return this.view(p);
  }
  // Uses the slot for a transaction that pays nobody (owner approval needed). Allowed while stopped:
  // it can only take money away from a payout, never send it anywhere new.
  async cancel(id, code) {
    const p = this.get(id), nowMs = this.now();
    if (p.state !== 'signed') throw new Refusal('refused', 'This payout is ' + p.state + '.');
    if (p.attempts.length >= MAX_ATTEMPTS + 2) throw new Refusal('refused', 'Too many transactions for this payout.');
    this.approve(code, nowMs);
    const a = p.chain === 'eth' ? await this.ethAttempt(p, 'cancel') : await this.btcAttempt(p, 'cancel');
    p.attempts.push(a); this.store.save();
    this.store.log('cancel_signed', { withdrawalId: id, txid: a.txid });
    return this.view(p);
  }
  // Reads the outcome from the signer's own node and records it once it is final.
  async sync(id) {
    const p = this.get(id);
    if (policy.FINAL.includes(p.state)) return this.view(p);
    const outcome = p.chain === 'eth' ? await this.ethOutcome(p) : await this.btcOutcome(p);
    if (outcome) {
      p.state = outcome.state; p.outcome = outcome; p.resolvedAt = new Date(this.now()).toISOString();
      if (p.chain === 'eth') this.state.nextNonce = Math.max(this.state.nextNonce ?? 0, p.slot.nonce + 1);
      if (outcome.state === 'paid') this.state.paidAddresses[p.chain + ':' + p.userRef + ':' + p.to] = p.resolvedAt;
      this.store.save();
      this.store.log('resolved', { withdrawalId: id, state: outcome.state, txid: outcome.txid, confirmations: outcome.confirmations });
    }
    return this.view(p);
  }
  async ethOutcome(p) {
    const chain = this.chains.eth, min = this.cfg.chains.eth.minConf;
    let latestBlock, nonceLatest;
    try { await chain.check(); latestBlock = await chain.blockNumber(); nonceLatest = await chain.nonce(this.wallets.eth.address, 'latest'); } catch (e) { throw new Refusal('unavailable', 'Ethereum node: ' + chainLib.scrub(e)); }
    for (const a of p.attempts) {
      let r; try { r = await chain.receipt(a.txid); } catch (e) { throw new Refusal('unavailable', 'Ethereum node: ' + chainLib.scrub(e)); }
      if (!r || !r.blockNumber) continue;
      const conf = latestBlock - Number(BigInt(r.blockNumber)) + 1;
      if (conf < min) return null;
      const ok = String(r.status).toLowerCase() === '0x1';
      return { state: a.kind === 'cancel' ? 'voided' : ok ? 'paid' : 'reverted', txid: a.txid, kind: a.kind, confirmations: conf, block: Number(BigInt(r.blockNumber)) };
    }
    // The nonce is used but by none of ours: someone else holds the key or the node is wrong.
    if (nonceLatest > p.slot.nonce) {
      // Only after the use is final (no receipt for any of ours at all).
      this.anomaly('nonce ' + p.slot.nonce + ' of the USDT payout wallet was used by a transaction the signer did not sign', { withdrawalId: p.withdrawalId });
      throw new Refusal('stopped', 'Stopped: the payout wallet was used outside the signer.');
    }
    return null;
  }
  async btcOutcome(p) {
    const chain = this.chains.btc, min = this.cfg.chains.btc.minConf;
    let tip; try { tip = await chain.tip(); } catch (e) { throw new Refusal('unavailable', 'Bitcoin API: ' + chainLib.scrub(e)); }
    const ours = new Set(p.attempts.map((a) => a.txid));
    for (const i of p.slot.inputs) {
      let s; try { s = await chain.outspend(i.txid, i.vout); } catch (e) { throw new Refusal('unavailable', 'Bitcoin API: ' + chainLib.scrub(e)); }
      if (!s?.spent) continue;
      if (!ours.has(s.txid)) {
        if (s.status?.confirmed) { this.anomaly('a payout coin was spent by a transaction the signer did not sign', { withdrawalId: p.withdrawalId, txid: s.txid }); throw new Refusal('stopped', 'Stopped: a payout coin was spent outside the signer.'); }
        continue;
      }
      if (!s.status?.confirmed) return null;
      const conf = tip - s.status.block_height + 1;
      if (conf < min) return null;
      const a = p.attempts.find((x) => x.txid === s.txid);
      return { state: a.kind === 'cancel' ? 'voided' : 'paid', txid: s.txid, kind: a.kind, confirmations: conf, block: s.status.block_height };
    }
    return null;
  }
  async balances() {
    const out = {};
    if (this.chains.eth) {
      const a = this.wallets.eth.address;
      try { out.eth = { address: a, usdtUnits: (await this.chains.eth.tokenBalance(a)).toString(), wei: (await this.chains.eth.ethBalance(a)).toString() }; } catch (e) { out.eth = { address: a, error: chainLib.scrub(e) }; }
    }
    if (this.chains.btc) {
      const a = this.wallets.btc.address;
      try { const list = await this.chains.btc.utxos(a); out.btc = { address: a, sats: list.filter((u) => u?.status?.confirmed).reduce((s, u) => s + u.value, 0), unconfirmedSats: list.filter((u) => !u?.status?.confirmed).reduce((s, u) => s + u.value, 0) }; } catch (e) { out.btc = { address: a, error: chainLib.scrub(e) }; }
    }
    return out;
  }
}

module.exports = { Payouts, Refusal, BUMP_MIN_GAP_MS, MAX_ATTEMPTS };
