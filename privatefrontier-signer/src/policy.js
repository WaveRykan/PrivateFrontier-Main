'use strict';
// The signer's own checks before a new payout (owner decision, October 2026: the business rules,
// limits and approvals are TokenBlox's existing withdrawal rules, applied on the website before a
// withdrawal is approved; the signer adds only technical and legal protections):
//   - nothing while stopped;
//   - a fresh sanctions list, and the destination not on it (fail closed when the list is stale);
//   - a valid address of the configured test network, never a TokenBlox payout wallet;
//   - Bitcoin: the satoshis must match the dollars being paid at the signer's own BTC price (5%
//     tolerance), so a wrong amount is never signed;
//   - one unresolved payout per chain, so each payout owns its nonce or coins.
const btc = require('./btc');
const eth = require('./eth');

const ID = /^wdr_[0-9a-z]{6,40}$/;
const REF = /^[A-Za-z0-9_-]{3,64}$/;
const FINAL = ['paid', 'voided', 'reverted'];

// Normalized address for the chain, or throws with the reason.
function normalizeAddress(cfg, chain, address) {
  if (chain === 'eth') {
    const why = eth.addressProblem(address); if (why) throw new Error(why);
    return String(address).trim().toLowerCase();
  }
  return btc.decodeAddress(address, cfg.network.btc).address;
}

// Checks a request's shape. Returns the cleaned request or { error }.
function shape(cfg, body) {
  const b = body || {};
  if (!ID.test(String(b.withdrawalId || ''))) return { error: 'withdrawalId is missing or malformed' };
  if (!REF.test(String(b.userRef || ''))) return { error: 'userRef is missing or malformed' };
  if (!['eth', 'btc'].includes(b.chain) || !cfg.chains[b.chain]) return { error: 'chain is not configured on this signer' };
  const payoutCents = Number(b.payoutCents), amountCents = Number(b.amountCents);
  if (!Number.isSafeInteger(payoutCents) || payoutCents < 100) return { error: 'payoutCents must be a whole number of cents, at least 100' };
  if (!Number.isSafeInteger(amountCents) || amountCents < payoutCents) return { error: 'amountCents must be a whole number of cents, at least payoutCents' };
  let to;
  try { to = normalizeAddress(cfg, b.chain, b.to); } catch (e) { return { error: 'the destination is not usable: ' + e.message }; }
  const out = { withdrawalId: b.withdrawalId, userRef: b.userRef, chain: b.chain, to, payoutCents, amountCents };
  if (b.chain === 'btc') {
    const sats = Number(b.sats);
    if (!Number.isSafeInteger(sats) || sats < btc.DUST) return { error: 'sats must be a whole number of satoshis above the dust limit' };
    out.sats = sats;
  }
  return out;
}

// { refuse, code } or { valueCents }.
function evaluate({ cfg, state, req, nowMs, ownAddresses, sanctions, btcPriceCents }) {
  if (state.stopped || cfg.forcedStop) return { refuse: 'stopped', code: 'stopped' };
  const sp = sanctions.problem(nowMs); if (sp) return { refuse: sp, code: 'unavailable' };
  if (sanctions.listed(req.chain, req.to)) return { refuse: 'the destination is on the sanctions list', code: 'refused', sanctioned: true };
  if (ownAddresses.map((a) => a.toLowerCase()).includes(req.to.toLowerCase())) return { refuse: 'the destination is a TokenBlox payout wallet', code: 'refused' };
  let valueCents = req.payoutCents;
  if (req.chain === 'btc') {
    if (!Number.isSafeInteger(btcPriceCents) || btcPriceCents <= 0) return { refuse: 'the BTC price is not available', code: 'unavailable' };
    valueCents = Math.ceil((req.sats * btcPriceCents) / 1e8);
    const allowed = Math.floor(req.payoutCents * (100 + cfg.chains.btc.priceTolerancePct) / 100);
    if (valueCents > allowed) return { refuse: 'the satoshis are worth more than the payout at the current price (' + valueCents + ' > ' + allowed + ' cents)', code: 'refused' };
  }
  const busy = Object.values(state.payouts).find((p) => p.chain === req.chain && !FINAL.includes(p.state) && p.withdrawalId !== req.withdrawalId);
  if (busy) return { refuse: 'another payout on this chain is not resolved yet (' + busy.withdrawalId + ')', code: 'busy' };
  return { valueCents };
}

module.exports = { ID, REF, FINAL, shape, evaluate, normalizeAddress };
