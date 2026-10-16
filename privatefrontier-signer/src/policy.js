'use strict';
// The signer's own rules for a new payout. They use only the signer's own records and its own
// reads of the chains, never the website's judgement, so a website that is broken into still
// cannot get more than these limits allow:
//   - nothing while stopped; nothing without a usable, fresh sanctions list;
//   - a valid address of the configured test network, not on the sanctions list, not a TokenBlox
//     payout wallet;
//   - at most maxTxCents per payout and the per-player and site-wide 24-hour totals, counting every
//     payout that is not proven void;
//   - one unresolved payout per chain (so each one owns its nonce or coins);
//   - the owner's approval code (this service's own authenticator secret) for: more than the
//     automatic limit, an address the signer first saw less than 24 hours ago (or never), the first
//     payout to an address for that player, or an address registered for more than one player.
const btc = require('./btc');
const eth = require('./eth');

const ID = /^wdr_[0-9a-z]{6,40}$/;
const REF = /^[A-Za-z0-9_-]{3,64}$/;
const FINAL = ['paid', 'voided', 'reverted'];
const DAY = 86400000;

function counted(p) { return Math.max(Number(p.amountCents) || 0, Number(p.valueCents) || 0); }
function dayTotals(state, userRef, nowMs) {
  let user = 0, site = 0;
  for (const p of Object.values(state.payouts)) {
    if (['voided', 'reverted'].includes(p.state)) continue;
    if (nowMs - Date.parse(p.createdAt) >= DAY) continue;
    site += counted(p);
    if (p.userRef === userRef) user += counted(p);
  }
  return { user, site };
}
const addrKey = (chain, a) => chain + ':' + a;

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

// { refuse: reason } | { needsApproval: [reasons], valueCents }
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
  const value = Math.max(valueCents, req.amountCents);
  if (value > cfg.limits.maxTxCents) return { refuse: 'above the hard limit of ' + cfg.limits.maxTxCents + ' cents per payout', code: 'refused' };
  const busy = Object.values(state.payouts).find((p) => p.chain === req.chain && !FINAL.includes(p.state) && p.withdrawalId !== req.withdrawalId);
  if (busy) return { refuse: 'another payout on this chain is not resolved yet (' + busy.withdrawalId + ')', code: 'busy' };
  const t = dayTotals(state, req.userRef, nowMs);
  if (t.user + value > cfg.limits.userDayCents) return { refuse: 'over the per-player limit of ' + cfg.limits.userDayCents + ' cents in 24 hours', code: 'limit' };
  if (t.site + value > cfg.limits.siteDayCents) return { refuse: 'over the site-wide limit of ' + cfg.limits.siteDayCents + ' cents in 24 hours', code: 'limit' };
  const reasons = [];
  if (value > cfg.limits.autoTxCents) reasons.push('above the automatic limit of ' + cfg.limits.autoTxCents + ' cents');
  const reg = state.addresses[addrKey(req.chain, req.to)];
  const mine = reg?.users?.[req.userRef];
  if (!mine) reasons.push('the signer has no record of this address for this player');
  else if (nowMs - Date.parse(mine) < cfg.limits.addressAgeMs) reasons.push('the address was registered less than ' + Math.round(cfg.limits.addressAgeMs / 3600000) + ' hours ago');
  if (reg && Object.keys(reg.users || {}).some((u) => u !== req.userRef)) reasons.push('the address is registered for more than one player');
  if (!state.paidAddresses[req.chain + ':' + req.userRef + ':' + req.to]) reasons.push('first payout to this address');
  return { needsApproval: reasons, valueCents };
}

module.exports = { ID, REF, FINAL, shape, evaluate, dayTotals, normalizeAddress, addrKey, counted };
