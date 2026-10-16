'use strict';
// Automatic crypto withdrawals (PROTOTYPE: TEST NETWORKS AND SANDBOX MONEY ONLY; owner request,
// October 2026; design: docs/financial/AUTO_PAYOUTS.md).
//
// Approved withdrawals to a player's USDT (ERC-20) or Bitcoin address are sent by the payout
// signing service (privatefrontier-signer, a separate service that holds the two payout wallets'
// keys). This website never holds a key. It decides which withdrawals may go out on their own,
// asks the signer, broadcasts the signed transaction to its own nodes and marks the withdrawal paid
// only after checking the chain itself (lib/usdtCheck.js, lib/btcCheck.js: 12 / 3 confirmations).
// Every existing withdrawal rule still applies first (cash.requestWithdrawal, review, holds, limits,
// country rules, payoutBlocker); manual payouts stay available as the fallback.
//
// Sent automatically only when ALL of these hold (otherwise the withdrawal waits for the owner):
//   - automatic payouts are on (owner switch, Admin → Finance) and nothing tripped them;
//   - the withdrawal is $25 or less; the player's automatic payouts stay within $50 in 24 hours and
//     the site's within $100 (owner's testing limits; above $50 a payout is never automatic);
//   - the payout address has been unchanged for 24 hours, was paid successfully before for this
//     player, and no other account uses it;
//   - no payment hold, no restriction, no risk signal in 30 days, nothing owed to TokenBlox;
//   - the player's country of residence allows withdrawals and the address is not on the sanctions
//     list (lib/sanctions.js; a stale list stops everything).
// The owner can approve a withdrawal that waits (fresh two-step code plus the signer's own approval
// code); it is then sent automatically, still within the limits. The signer checks every payout
// again with its own records and limits.
//
// Never two payments: the signer ties each withdrawal to one nonce (USDT) or one set of coins
// (Bitcoin) before signing, so every transaction for it (payout, fee bump, cancellation) conflicts
// with the others and at most one can be confirmed. This module saves "signing" before it asks and
// only ever asks again for the same withdrawal; a timeout or crash just repeats the same request.
// Money moves to payout:in_flight (cash.markProcessing) only once a transaction exists, and before
// anything is broadcast.
//
// Configuration (server environment; nothing here works in production in this build):
//   AUTO_PAYOUTS=1, AUTO_PAYOUT_NETWORK=testnet|regtest (mainnet is refused), TOKENBLOX_SANDBOX=1
//   SIGNER_URL (the signer's private address), SIGNER_API_SECRET (shared with the signer only)
//   USDT: AUTO_PAYOUT_ETH_RPC_URL [, _2], AUTO_PAYOUT_USDT_CONTRACT (test token),
//         AUTO_PAYOUT_ETH_ADDRESS (the signer's USDT wallet, pinned), AUTO_PAYOUT_ETH_CHAIN_ID (regtest)
//   Bitcoin: AUTO_PAYOUT_BTC_API_URL and _2 (two Esplora APIs), AUTO_PAYOUT_BTC_ADDRESS (pinned)
const crypto = require('crypto');
const { now, audit, notify } = require('./store');

const LIMITS = Object.freeze({ autoTxCents: 2500, maxTxCents: 5000, playerDayCents: 5000, siteDayCents: 10000, addressAgeMs: 24 * 3600000, walletMaxCents: 25000, walletLowCents: 5000 });
const CHAINS = { eth: { provider: 'manual_usdt', asset: 'USDT', label: 'USDT (ERC-20)' }, btc: { provider: 'manual_btc', asset: 'BTC', label: 'Bitcoin' } };
const NETWORKS = {
  testnet: { name: 'testnet', label: 'Test networks (Bitcoin testnet, Ethereum Sepolia)', eth: { chainId: '0xaa36a7', explorer: 'https://sepolia.etherscan.io/tx/' }, btc: { net: 'testnet', explorer: 'https://mempool.space/testnet/tx/', minTip: 1 } },
  regtest: { name: 'regtest', label: 'Local test chains', eth: { chainId: null, explorer: null }, btc: { net: 'regtest', explorer: null, minTip: 0 } }
};
const BUMP_AFTER_MS = { eth: 20 * 60000, btc: 2 * 3600000 };
const MAX_ATTEMPTS = 4;
const STUCK_ALERT_MS = 6 * 3600000;
const CODE_TTL_MS = 2 * 60000;
const DAY = 86400000;
const usd = (c) => '$' + (Number(c || 0) / 100).toFixed(2);
const on = (v) => /^(1|true|yes)$/i.test(String(v || '').trim());
const env = (k) => String(process.env[k] || '').trim();
const scrub = (e) => String(e?.message || e).replace(/https?:\/\/\S+/g, '[url]').slice(0, 200);
// https anywhere; plain http only on this machine (tests) or Railway's private network.
const urlOk = (u) => /^https:\/\/\S+$/i.test(u) || (process.env.NODE_ENV !== 'production' && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/\S*)?$/i.test(u)) || /^http:\/\/[a-z0-9-]+\.railway\.internal(:\d+)?(\/\S*)?$/i.test(u);

// ---------------- configuration ----------------
function config() {
  const network = env('AUTO_PAYOUT_NETWORK'), n = NETWORKS[network] || null;
  const c = { requested: on(env('AUTO_PAYOUTS')), network, n, signerUrl: env('SIGNER_URL').replace(/\/+$/, ''), secret: env('SIGNER_API_SECRET'), eth: null, btc: null };
  if (!n) return c;
  const rpc = [env('AUTO_PAYOUT_ETH_RPC_URL'), env('AUTO_PAYOUT_ETH_RPC_URL_2')].filter(Boolean);
  const contract = env('AUTO_PAYOUT_USDT_CONTRACT').toLowerCase(), address = env('AUTO_PAYOUT_ETH_ADDRESS').toLowerCase();
  let chainId = n.eth.chainId;
  if (network === 'regtest') { const x = env('AUTO_PAYOUT_ETH_CHAIN_ID') || '31337'; chainId = /^\d{1,12}$/.test(x) && x !== '1' ? '0x' + BigInt(x).toString(16) : null; }
  if (rpc.length && rpc.every(urlOk) && new Set(rpc).size === rpc.length && /^0x[0-9a-f]{40}$/.test(contract) && contract !== require('./usdtCheck').USDT_CONTRACT && /^0x[0-9a-f]{40}$/.test(address) && chainId) c.eth = { rpc, contract, address, chainId };
  const apis = [env('AUTO_PAYOUT_BTC_API_URL'), env('AUTO_PAYOUT_BTC_API_URL_2')].map((u) => u.replace(/\/+$/, ''));
  const baddr = env('AUTO_PAYOUT_BTC_ADDRESS'), btc = require('./btc');
  if (apis.every(urlOk) && apis[0] !== apis[1] && baddr && !btc.addressProblem(baddr, n.btc.net)) c.btc = { apis, address: btc.normalize(baddr) };
  return c;
}
function setupProblem(c = config()) {
  if (!c.requested) return 'AUTO_PAYOUTS is not switched on.';
  if (/^(mainnet|main|bitcoin|ethereum)$/i.test(c.network)) return 'Mainnet is refused by this build: automatic payouts are a test-network prototype.';
  if (!c.n) return 'AUTO_PAYOUT_NETWORK must be "testnet" or "regtest".';
  if (!require('./sandbox').on()) return 'Automatic payouts run only in sandbox money mode (test money) in this build.';
  if (!urlOk(c.signerUrl)) return 'SIGNER_URL must be the signing service\'s private address.';
  if (c.secret.length < 32) return 'SIGNER_API_SECRET must be at least 32 characters (the same value as the signer\'s).';
  if (!c.eth && !c.btc) return 'Neither chain is set up: USDT needs AUTO_PAYOUT_ETH_RPC_URL, AUTO_PAYOUT_USDT_CONTRACT and AUTO_PAYOUT_ETH_ADDRESS; Bitcoin needs AUTO_PAYOUT_BTC_API_URL, AUTO_PAYOUT_BTC_API_URL_2 and AUTO_PAYOUT_BTC_ADDRESS.';
  // The automatic wallets are their own: never the manual payout wallets or the NOWPayments ones.
  const others = [require('./usdtCheck').fromAddress(), ...require('./btcCheck').fromAddresses(), ...require('./nowpayments').walletReport().map((r) => r.address)].filter(Boolean).map((a) => String(a).toLowerCase());
  if (c.eth && others.includes(c.eth.address)) return 'AUTO_PAYOUT_ETH_ADDRESS must be a separate wallet (not the manual payout wallet or a NOWPayments wallet).';
  if (c.btc && others.includes(c.btc.address.toLowerCase())) return 'AUTO_PAYOUT_BTC_ADDRESS must be a separate wallet (not the manual payout wallet or a NOWPayments wallet).';
  return '';
}
const configured = () => !setupProblem();
function methodOn(chain) { const c = config(); return !setupProblem(c) && Boolean(c[chain]); }
// The Bitcoin network payout addresses must belong to while the prototype is set up.
function btcNetwork() { const c = config(); return !setupProblem(c) && c.btc ? c.n.btc.net : 'mainnet'; }
const ownWallets = () => { const c = config(); return [c.eth?.address, c.btc?.address].filter(Boolean).map((a) => a.toLowerCase()); };
const isOwnWallet = (a) => ownWallets().includes(String(a || '').trim().toLowerCase());
const chainOf = (provider) => Object.keys(CHAINS).find((k) => CHAINS[k].provider === provider) || null;

// ---------------- owner settings (settings.finance.autoPayouts, stored with the finance settings) ----------------
function settings(db) { return { enabled: false, tripped: null, ...(db.settings?.finance?.autoPayouts || {}) }; }
function setSettings(db, patch) { db.settings = db.settings || {}; db.settings.finance = { ...(db.settings.finance || {}), autoPayouts: { ...settings(db), ...patch } }; }
const withdrawals = (db) => { const f = require('./financeAdmin').ensure(db); if (!Array.isArray(f.withdrawals)) f.withdrawals = []; return f.withdrawals; };
const status = (db) => { const f = require('./financeAdmin').ensure(db); f.autoPayoutStatus = f.autoPayoutStatus || {}; return f.autoPayoutStatus; };
function log(db, actor, action, w, detail = {}, reason = '') {
  audit(db, { actorUserId: actor?.id || null, action: 'auto_payout_' + action, targetType: w ? 'withdrawal' : 'finance', targetId: w ? w.id : 'auto_payouts', after: { ...(w ? { status: w.status, amountCents: w.amountCents, payoutCents: w.payoutCents, state: w.autoPayout?.state || null } : {}), ...detail }, reason });
  require('./security').logEvent(db, { type: 'finance_auto_payout_' + action, severity: 'high', userId: w?.userId || null, detail: (actor ? '@' + actor.username : 'The automatic payout job') + ': ' + action.replace(/_/g, ' ') + (w ? ' ' + w.id + ' (' + usd(w.payoutCents) + ')' : '') + (reason ? ' — ' + String(reason).slice(0, 120) : '') });
}
const alert = (db, type, title, text) => require('./economy').alertOwners(db, 'finance_auto_payout_' + type, title, text);
const cleanReason = (r) => String(r || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 300);
const isOwner = (u) => require('./roles').isOwner(u);

// Turning automatic payouts ON: the owner, a fresh two-step code (the route) and a reason. An
// optional signer approval code starts the signer again if it was stopped.
function switchOn(db, actor, reason, { signerCode = '' } = {}, nowMs = Date.now()) {
  if (!isOwner(actor)) return { error: 'Only the owner can turn automatic payouts on.' };
  const p = setupProblem(); if (p) return { error: p };
  const why = cleanReason(reason); if (why.length < 10) return { error: 'Write why (at least 10 characters).' };
  const code = String(signerCode || '').trim();
  if (code && !/^\d{6}$/.test(code)) return { error: 'The signer approval code is 6 digits.' };
  const before = settings(db);
  setSettings(db, { enabled: true, enabledAt: new Date(nowMs).toISOString(), enabledBy: actor.id, tripped: null, stopReason: null, stopRequestedAt: null, signerStopSentAt: null, ...(code ? { startCode: code, startCodeUntil: nowMs + CODE_TTL_MS } : {}) });
  log(db, actor, 'switched_on', null, { wasTripped: before.tripped?.reason || null }, why);
  return { ok: true };
}
// The emergency stop: the owner or a withdrawal reviewer, at once, no code (stopping is always
// safe). No new payout is signed; the signer is told to stop on the next run (within a minute).
function stop(db, actor, reason, nowMs = Date.now()) {
  const roles = require('./roles');
  if (!isOwner(actor) && !roles.can(db, actor, 'finance_withdrawal_review')) return { error: 'Only the owner or a withdrawal reviewer can stop automatic payouts.' };
  const why = cleanReason(reason) || 'Emergency stop';
  setSettings(db, { enabled: false, stoppedAt: new Date(nowMs).toISOString(), stoppedBy: actor.id, stopReason: why, stopRequestedAt: new Date(nowMs).toISOString(), signerStopSentAt: null });
  log(db, actor, 'stopped', null, {}, why);
  alert(db, 'stopped', 'Automatic payouts stopped', '@' + actor.username + ' stopped automatic payouts: ' + why + '. Payouts already sent are still checked; nothing new is signed.');
  return { ok: true };
}
// Something the job cannot explain: stop at once and tell the owner.
function trip(db, reason, nowMs = Date.now()) {
  if (settings(db).tripped) return;
  setSettings(db, { enabled: false, tripped: { at: new Date(nowMs).toISOString(), reason: String(reason).slice(0, 300) }, stopRequestedAt: new Date(nowMs).toISOString(), signerStopSentAt: null });
  log(db, null, 'tripped', null, {}, reason);
  alert(db, 'tripped', 'Automatic payouts stopped themselves', 'Automatic payouts stopped: ' + reason + ' Check it in Admin → Finance → Automatic payouts before turning them on again.');
}

// ---------------- which withdrawals may go out on their own ----------------
const destOf = (db, w) => { const u = (db.users || []).find((x) => x.id === w.userId); return { user: u, dest: (u?.payoutDestinations || []).find((d) => d.id === w.destinationId && d.verifiedAt && !d.removedAt) || null }; };
const sameAddr = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();
function autoTotals(db, userId, nowMs, exceptId = null) {
  let player = 0, site = 0;
  for (const w of withdrawals(db)) {
    if (!w.autoPayout || w.id === exceptId || !['signing', 'sent', 'paid', 'reverted', 'voided'].includes(w.autoPayout.state)) continue;
    if (['voided', 'returned'].includes(w.autoPayout.state)) continue;
    const at = Date.parse(w.autoPayout.startedAt || w.createdAt);
    if (nowMs - at >= DAY) continue;
    site += w.amountCents; if (w.userId === userId) player += w.amountCents;
  }
  return { player, site };
}
// { chain, block?, wait?, reasons[] } — block: never automatic (the owner pays by hand or rejects);
// wait: retried later on its own; reasons: the owner's approval makes it automatic.
function eligibility(db, w, nowMs = Date.now()) {
  const out = { chain: null, reasons: [], wait: '', block: '' };
  const { user, dest } = destOf(db, w);
  if (!user || !dest) { out.block = 'The payout address changed or is missing since the request.'; return out; }
  out.chain = chainOf(dest.provider);
  if (!out.chain || !methodOn(out.chain)) { out.block = 'Automatic payouts are not set up for this payout method.'; return out; }
  const cash = require('./cash');
  if (w.amountCents > LIMITS.maxTxCents) { out.block = 'Above ' + usd(LIMITS.maxTxCents) + ': never sent automatically. Pay it by hand.'; return out; }
  if (isOwnWallet(dest.account)) { out.block = 'The address is a TokenBlox payout wallet.'; return out; }
  const home = require('./countries').residence(user);
  if (!home) out.reasons.push('The player\'s country of residence is not recorded.');
  else if (!require('./countries').allowed(db, home, 'withdrawal')) { out.block = 'Withdrawals are not allowed in the player\'s country of residence (' + home + ').'; return out; }
  const sp = require('./sanctions').problem(nowMs);
  if (sp) { out.wait = 'Automatic payouts are waiting: ' + sp + '.'; }
  else if (require('./sanctions').listed(out.chain, dest.account)) { out.block = 'The payout address is on the sanctions list. Do not pay it; reject the withdrawal.'; return out; }
  // A payment hold, a restricted account or a risk signal after approval stops every payout, manual
  // or automatic; the owner's approval does not override it (hold or reject it in Withdrawals).
  const blocker = cash.payoutBlocker(db, w);
  if (blocker) { out.block = blocker; return out; }
  const exit = cash.exitOpen(db); if (exit.error) out.wait = out.wait || 'Withdrawals are paused: ' + exit.error;
  if (w.amountCents > LIMITS.autoTxCents) out.reasons.push('Above the automatic limit of ' + usd(LIMITS.autoTxCents) + '.');
  if (nowMs - Date.parse(dest.verifiedAt) < LIMITS.addressAgeMs) out.reasons.push('The payout address was set less than 24 hours ago.');
  const paidBefore = withdrawals(db).some((x) => x.userId === w.userId && x.status === 'completed' && (sameAddr(x.autoPayout?.address, dest.account) || sameAddr(x.manualPayout?.address, dest.account)));
  if (!paidBefore) out.reasons.push('First payout to this address.');
  const shared = (db.users || []).some((u) => u.id !== w.userId && (u.payoutDestinations || []).some((d) => sameAddr(d.account, dest.account)));
  if (shared) out.reasons.push('Another account uses this payout address.');
  const f = db.finance || {};
  if ((f.riskFlags || []).some((r) => r.userId === w.userId && nowMs - Date.parse(r.createdAt) < 30 * DAY)) out.reasons.push('Risk signals on the account in the last 30 days.');
  if ((f.exposures || []).some((x) => x.userId === w.userId && !x.resolvedAt) || (f.receivables || []).some((x) => x.userId === w.userId && !x.settledAt)) out.reasons.push('The player owes TokenBlox money.');
  const t = autoTotals(db, w.userId, nowMs, w.id);
  if (t.player + w.amountCents > LIMITS.playerDayCents) out.wait = out.wait || 'The player\'s automatic payouts would pass ' + usd(LIMITS.playerDayCents) + ' in 24 hours; it waits.';
  if (t.site + w.amountCents > LIMITS.siteDayCents) out.wait = out.wait || 'Automatic payouts would pass ' + usd(LIMITS.siteDayCents) + ' in 24 hours across TokenBlox; it waits.';
  return out;
}

// ---------------- owner actions on one withdrawal (routes check the fresh two-step code) ----------------
const findW = (db, wid) => withdrawals(db).find((x) => x.id === wid);
function approve(db, actor, wid, signerCode, reason, nowMs = Date.now()) {
  if (!isOwner(actor)) return { error: 'Only the owner approves automatic payouts.' };
  const w = findW(db, wid); if (!w) return { error: 'Withdrawal not found.' };
  if (w.userId === actor.id) return { error: 'You cannot approve your own withdrawal.' };
  if (w.status !== 'approved' || !['review', 'waiting', 'approved'].includes(w.autoPayout?.state)) return { error: 'This withdrawal is not waiting for an automatic payout decision.' };
  const code = String(signerCode || '').trim();
  if (!/^\d{6}$/.test(code)) return { error: 'Enter the 6-digit approval code from the payout signer\'s authenticator entry (not your website code).' };
  const why = cleanReason(reason); if (why.length < 10) return { error: 'Write what you checked (at least 10 characters).' };
  const el = eligibility(db, w, nowMs);
  if (el.block) return { error: el.block };
  w.autoPayout = { ...w.autoPayout, state: 'approved', approval: { by: actor.id, at: new Date(nowMs).toISOString(), reason: why, reasons: el.reasons, code, codeUntil: nowMs + CODE_TTL_MS } };
  log(db, actor, 'approved', w, { reasons: el.reasons }, why);
  return { ok: true, withdrawal: w, waiting: el.wait || '' };
}
function cancel(db, actor, wid, signerCode, reason, nowMs = Date.now()) {
  if (!isOwner(actor)) return { error: 'Only the owner cancels automatic payouts.' };
  const w = findW(db, wid); if (!w) return { error: 'Withdrawal not found.' };
  if (w.status !== 'processing' || w.autoPayout?.state !== 'sent') return { error: 'Only a payout that was signed and is not confirmed can be cancelled.' };
  if ((w.autoPayout.attempts || []).some((a) => a.kind === 'cancel')) return { error: 'A cancellation is already signed for this payout.' };
  const code = String(signerCode || '').trim();
  if (!/^\d{6}$/.test(code)) return { error: 'Enter the 6-digit approval code from the payout signer\'s authenticator entry.' };
  const why = cleanReason(reason); if (why.length < 10) return { error: 'Write why (at least 10 characters).' };
  w.autoPayout.cancelRequest = { by: actor.id, at: new Date(nowMs).toISOString(), reason: why, code, codeUntil: nowMs + CODE_TTL_MS };
  log(db, actor, 'cancel_requested', w, {}, why);
  return { ok: true, withdrawal: w };
}
// The money goes back to the player only when the chain shows that this payout can never pay:
// its nonce or coins were used by the cancellation (void) or by a transfer that failed (reverted),
// confirmed on the website's own nodes and recorded by the signer.
function returnToPlayer(db, actor, wid, reason) {
  if (!isOwner(actor)) return { error: 'Only the owner returns a payout to the player.' };
  const w = findW(db, wid); if (!w) return { error: 'Withdrawal not found.' };
  const ap = w.autoPayout;
  if (w.status !== 'processing' || !['voided', 'reverted'].includes(ap?.state)) return { error: 'Only a payout proven not paid (cancelled or failed on the chain) can be returned.' };
  if (!['voided', 'reverted'].includes(ap.signerState)) return { error: 'The signer has not confirmed the outcome yet; wait for the next check.' };
  const why = cleanReason(reason); if (why.length < 10) return { error: 'Write why (at least 10 characters).' };
  const r = require('./cash').applyPayoutResult(db, w, 'failed', 'auto');
  if (r.error) return r;
  ap.state = 'returned'; ap.returnedAt = now(); ap.returnedBy = actor.id;
  log(db, actor, 'returned', w, { outcome: ap.outcome || null }, why);
  return { ok: true, withdrawal: w };
}

// ---------------- talking to the signer ----------------
// Requests are signed with SIGNER_API_SECRET (HMAC-SHA256 of method, path, time, a random nonce
// and the body's hash) and every answer must carry the signer's signature over our nonce.
function signerHeaders(secret, method, pathname, body, nowMs = Date.now()) {
  const nonce = crypto.randomBytes(16).toString('hex'), bodyHash = crypto.createHash('sha256').update(body || '').digest('hex');
  const sig = crypto.createHmac('sha256', secret).update([method, pathname, String(nowMs), nonce, bodyHash].join('\n')).digest('hex');
  return { 'x-signer-timestamp': String(nowMs), 'x-signer-nonce': nonce, 'x-signer-signature': sig };
}
async function signerCall(c, method, pathname, body = null, { fetchImpl = globalThis.fetch, testNow = null } = {}) {
  const text = body ? JSON.stringify(body) : '';
  const h = signerHeaders(c.secret, method, pathname, text);
  if (text) h['content-type'] = 'application/json';
  if (testNow !== null && process.env.NODE_ENV !== 'production') h['x-signer-test-now'] = String(testNow);
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 30000);
  try {
    const res = await fetchImpl(c.signerUrl + pathname, { method, headers: h, body: text || undefined, signal: ctl.signal });
    const out = await res.text();
    const want = crypto.createHmac('sha256', c.secret).update('response\n' + h['x-signer-nonce'] + '\n' + crypto.createHash('sha256').update(out).digest('hex')).digest('hex');
    const got = String(res.headers.get('x-signer-response-signature') || '');
    if (got.length !== want.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want))) throw new Error('the answer is not signed by the payout signer');
    return { status: res.status, json: JSON.parse(out) };
  } catch (e) { throw new Error(e.name === 'AbortError' ? 'the payout signer did not answer within 30 seconds' : scrub(e)); } finally { clearTimeout(timer); }
}

// ---------------- chains (the website's own nodes) ----------------
async function ethRpc(url, method, params, fetchImpl) {
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 15000);
  try {
    const res = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: ctl.signal });
    const j = await res.json();
    if (j.error) { const e = new Error(String(j.error.message || 'error').slice(0, 160)); e.rpc = true; throw e; }
    return j.result;
  } finally { clearTimeout(timer); }
}
// Broadcast to every configured node / API. An answer that the chain already has it is fine.
const KNOWN = /already known|already in (the )?mempool|txn-already|nonce too low|already exists|inputs-missingorspent|Transaction already in block chain|replacement transaction underpriced/i;
async function broadcast(c, chain, raw, fetchImpl) {
  const errors = []; let okCount = 0;
  if (chain === 'eth') for (const url of c.eth.rpc) { try { await ethRpc(url, 'eth_sendRawTransaction', [raw], fetchImpl); okCount++; } catch (e) { if (KNOWN.test(e.message)) okCount++; else errors.push(scrub(e)); } }
  else for (const base of c.btc.apis) {
    try { const res = await fetchImpl(base + '/tx', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: raw }); const t = await res.text(); if (res.ok || KNOWN.test(t)) okCount++; else errors.push('HTTP ' + res.status + ' ' + t.slice(0, 120)); } catch (e) { errors.push(scrub(e)); }
  }
  return { ok: okCount > 0, errors };
}
// The on-chain state of one payout: { state: paid | voided | reverted | pending, attempt, detail, feeUnits }
async function chainState(c, w, fetchImpl) {
  const ap = w.autoPayout, usdtCheck = require('./usdtCheck'), btcCheck = require('./btcCheck');
  if (ap.chain === 'eth') {
    for (const a of ap.attempts || []) {
      const evs = [];
      for (const url of c.eth.rpc) evs.push(await usdtCheck.fetchEvidence(a.txid, url).catch((e) => ({ error: scrub(e) })));
      if (evs.some((e) => e.error)) return { state: 'pending', reason: 'An Ethereum node could not be read: ' + evs.find((e) => e.error).error };
      if (evs.every((e) => !e.receipt)) continue;
      if (!evs.every((e) => e.receipt && e.receipt.blockHash === evs[0].receipt.blockHash)) return { state: 'pending', reason: 'The Ethereum nodes do not agree yet.' };
      const ev = evs[0], conf = Number(BigInt(ev.latest) - BigInt(ev.receipt.blockNumber) + 1n);
      const fee = BigInt(ev.receipt.gasUsed || '0x0') * BigInt(ev.receipt.effectiveGasPrice || '0x0');
      if (a.kind === 'cancel') {
        if (conf < 12) return { state: 'pending', attempt: a, reason: 'Cancellation mined; waiting for confirmations (' + conf + ' of 12).', confirmations: conf };
        return { state: 'voided', attempt: a, confirmations: conf, feeWei: fee };
      }
      const v = usdtCheck.check(ev, { txHash: a.txid, address: ap.address, payoutCents: w.payoutCents, notBeforeMs: Date.parse(w.createdAt), from: c.eth.address, chainId: c.eth.chainId, contract: c.eth.contract });
      if (v.state === 'verified') return { state: 'paid', attempt: a, detail: v, confirmations: v.detail.confirmations, feeWei: fee };
      if (v.state === 'rejected' && String(ev.receipt.status).toLowerCase() === '0x0') return conf >= 12 ? { state: 'reverted', attempt: a, confirmations: conf, feeWei: fee, reason: v.reason } : { state: 'pending', attempt: a, reason: 'The transfer failed on the chain; waiting for confirmations before it is final.', confirmations: conf };
      if (v.state === 'rejected') return { state: 'mismatch', attempt: a, reason: v.reason };
      return { state: 'pending', attempt: a, reason: v.reason, confirmations: v.detail?.confirmations || 0 };
    }
    return { state: 'pending', reason: 'Not mined yet.' };
  }
  const apis = c.btc.apis.map((u) => btcCheck.api(u, { fetchImpl, minTip: c.n.btc.minTip }));
  let tips; try { tips = []; for (const a of apis) tips.push(await a.tip()); } catch (e) { return { state: 'pending', reason: 'A Bitcoin API could not be read: ' + scrub(e) }; }
  for (const a of ap.attempts || []) {
    const txs = []; for (const x of apis) txs.push(await x.tx(a.txid).catch(() => null));
    if (a.kind === 'cancel') {
      if (!txs.every((t) => t?.status?.confirmed) || !btcCheck.sameTx(txs[0], txs[1])) continue;
      const conf = Math.min(...tips.map((h) => h - txs[0].status.block_height + 1));
      if (!txs[0].vout.every((o) => sameAddr(o.scriptpubkey_address, c.btc.address))) return { state: 'mismatch', attempt: a, reason: 'The cancellation pays an address other than the payout wallet.' };
      if (conf < 3) return { state: 'pending', attempt: a, reason: 'Cancellation mined; waiting for confirmations (' + conf + ' of 3).', confirmations: conf };
      return { state: 'voided', attempt: a, confirmations: conf, feeSats: txs[0].fee };
    }
    const v = btcCheck.checkClaim({ txs, tips, address: ap.address, sats: ap.sats, fromAddrs: [c.btc.address], notBeforeMs: Date.parse(w.createdAt), minConf: 3 });
    if (v.state === 'verified') return { state: 'paid', attempt: a, detail: v, confirmations: v.detail.confirmations, feeSats: v.detail.fee };
    if (v.state === 'rejected') return { state: 'mismatch', attempt: a, reason: v.reason };
    if (txs.some(Boolean)) return { state: 'pending', attempt: a, reason: v.reason, confirmations: v.detail?.confirmations || 0 };
  }
  return { state: 'pending', reason: 'Not mined yet.' };
}

// ---------------- prices for the books (network fees in dollars) ----------------
let ethPrice = null;
async function ethPriceCents({ fetchImpl = globalThis.fetch, nowMs = Date.now() } = {}) {
  if (ethPrice && nowMs - ethPrice.at < 5 * 60000 && nowMs >= ethPrice.at) return ethPrice.cents;
  const base = process.env.NODE_ENV !== 'production' ? env('AUTO_PAYOUT_PRICE_TEST_BASE').replace(/\/+$/, '') : '';
  const src = [[base ? base + '/coinbase-eth' : 'https://api.coinbase.com/v2/prices/ETH-USD/spot', (j) => j?.data?.currency === 'USD' && j.data.amount], [base ? base + '/kraken-eth' : 'https://api.kraken.com/0/public/Ticker?pair=ETHUSD', (j) => !(j?.error || []).length && Object.values(j?.result || {})[0]?.c?.[0]]];
  const got = [];
  for (const [url, read] of src) { const res = await fetchImpl(url); if (!res.ok) throw new Error('ETH price HTTP ' + res.status); const v = Number(read(await res.json())); if (!(v > 10 && v < 1000000)) throw new Error('no usable ETH price'); got.push(Math.round(v * 100)); }
  const lo = Math.min(...got), hi = Math.max(...got);
  if ((hi - lo) * 50 > lo) throw new Error('the ETH price sources disagree by more than 2%');
  ethPrice = { cents: Math.round((lo + hi) / 2), at: nowMs };
  return ethPrice.cents;
}
const weiToCents = (wei, priceCents) => Number((BigInt(wei) * BigInt(priceCents) + 10n ** 18n - 1n) / 10n ** 18n);

// The signer's answer to a payout request, applied in the queue. Returns { changed, ap } where ap is
// a copy of the withdrawal's automatic payout record once a transaction exists (else null).
function applySigned(db, wid, r, nowMs) {
  const cash = require('./cash');
  const w = withdrawals(db).find((x) => x.id === wid);
  if (!w || !w.autoPayout || w.autoPayout.state !== 'signing') return { changed: false, ap: null };
  const ap = w.autoPayout;
  if (r.status === 200) {
    // A transaction exists now: the money moves to payout:in_flight before anything is broadcast.
    if (w.status === 'approved') { cash.markProcessing(db, w); w.payoutProvider = 'auto_' + ap.chain; }
    ap.state = 'sent'; ap.attempts = r.json.attempts; ap.lastAttemptAt = r.json.attempts[r.json.attempts.length - 1].at;
    ap.signerApprovedBy = r.json.approvedBy || null;
    if (ap.approval) delete ap.approval.code;
    log(db, null, 'signed', w, { txid: ap.attempts[0].txid, chain: ap.chain, approvedBy: ap.signerApprovedBy });
    return { changed: true, ap: JSON.parse(JSON.stringify(ap)) };
  }
  const code = r.json?.error, msg = String(r.json?.message || code || 'refused').slice(0, 300);
  if (w.status !== 'approved') { ap.why = 'The signer did not answer as expected (' + msg + '); it is asked again.'; return { changed: true, ap: null }; }
  if (ap.approval) delete ap.approval.code;
  if (code === 'approval_required' || code === 'approval_invalid' || code === 'approval_locked') {
    ap.state = 'review'; ap.reasons = [...new Set([...(ap.reasons || []), ...(r.json.reasons || []).map((x) => 'Signer: ' + x + '.')])]; ap.why = code === 'approval_required' ? '' : msg; delete ap.approval;
    alert(db, 'review', 'A withdrawal waits for your decision', 'Withdrawal ' + w.id + ' needs the signer\'s approval code: ' + msg);
  } else if (code === 'conflict') { ap.state = 'blocked'; ap.why = msg; trip(db, 'The signer reported a conflict for ' + w.id + ' (signed before with other details).', nowMs); }
  else if (code === 'refused') { ap.state = 'blocked'; ap.why = 'Signer: ' + msg; alert(db, 'refused', 'The payout signer refused a withdrawal', 'Withdrawal ' + w.id + ': ' + msg + ' Pay it by hand or reject it.'); }
  else { ap.state = 'waiting'; ap.why = 'Signer: ' + msg; if (ap.alerted !== code) { ap.alerted = code; alert(db, 'waiting', 'Automatic payouts are waiting', 'Withdrawal ' + w.id + ': ' + msg); } }
  log(db, null, 'signer_refused', w, { code }, msg);
  return { changed: true, ap: null };
}

// ---------------- the job ----------------
let running = false, bound = null;
async function run(loadDb, saveDb, opts = {}) {
  bound = { loadDb, saveDb };
  if (running) return { skipped: true };
  running = true;
  try { return await runOnce(loadDb, saveDb, opts); } finally { running = false; }
}
// Runs the job soon after an owner action (outside the request; never awaited in a POST).
function kick(opts = {}) { if (bound) setTimeout(() => run(bound.loadDb, bound.saveDb, opts).catch((e) => console.error('[auto payouts]', scrub(e))), 20).unref?.(); }

async function runOnce(loadDb, saveDb, opts = {}) {
  const c = config();
  if (setupProblem(c)) return { off: setupProblem(c) };
  const security = require('./security'), cash = require('./cash');
  const nowMs = opts.nowMs ?? Date.now(), fetchImpl = opts.fetchImpl || globalThis.fetch;
  const callOpts = { fetchImpl, testNow: opts.signerTestNow ?? null };
  const S = (m, p, b) => signerCall(c, m, p, b, callOpts);
  const report = { signed: 0, broadcast: 0, paid: 0, errors: [] };
  // Sanctions list, prices, the signer's health and balances: read before anything is decided.
  await require('./sanctions').refresh({ fetchImpl, nowMs }).catch(() => {});
  if (c.btc) await require('./btcCheck').refreshPrice({ fetchImpl, nowMs }).catch(() => {});
  let health = null, healthError = '';
  try { const h = await S('GET', '/v1/health'); if (h.status === 200) health = h.json; else healthError = 'HTTP ' + h.status; } catch (e) { healthError = scrub(e); }
  let balances = null;
  if (health && (opts.forceBalances || !status(loadDb()).balancesAt || nowMs - Date.parse(status(loadDb()).balancesAt) > 5 * 60000)) { try { const b = await S('GET', '/v1/balances'); if (b.status === 200) balances = b.json; } catch {} }

  // Step 1 (in the queue): record what was seen, decide what to do.
  const work = await security.serialize(async () => {
    const db = loadDb();
    let changed = false;
    const st0 = settings(db), stat = status(db);
    const healthView = health ? { ok: true, stopped: health.stopped || null, network: health.network, wallets: health.wallets, anomalies: (health.anomalies || []).length, sanctions: health.sanctions?.problem || null } : { ok: false, error: healthError };
    if (JSON.stringify(stat.health) !== JSON.stringify(healthView)) { stat.health = healthView; stat.healthAt = new Date(nowMs).toISOString(); changed = true; }
    if (balances) { stat.balances = balances; stat.balancesAt = new Date(nowMs).toISOString(); changed = true; }
    // The signer must be the one this website was set up with.
    if (health) {
      const wrong = health.network !== c.network ? 'the signer runs on ' + health.network + ', the website on ' + c.network
        : c.eth && String(health.wallets?.eth || '').toLowerCase() !== c.eth.address ? 'the signer\'s USDT wallet is not AUTO_PAYOUT_ETH_ADDRESS'
          : c.eth && String(health.eth?.contract || '').toLowerCase() !== c.eth.contract ? 'the signer uses another USDT token contract'
            : c.btc && String(health.wallets?.btc || '').toLowerCase() !== c.btc.address.toLowerCase() ? 'the signer\'s Bitcoin wallet is not AUTO_PAYOUT_BTC_ADDRESS' : '';
      if (wrong && !st0.tripped) { trip(db, 'Setup mismatch: ' + wrong + '.', nowMs); changed = true; }
      if ((health.anomalies || []).length && !st0.tripped && st0.enabled) { trip(db, 'The payout signer reported an anomaly: ' + String(health.anomalies[health.anomalies.length - 1].reason).slice(0, 160), nowMs); changed = true; }
    }
    // Wallet alerts (once a day each).
    if (balances) {
      const day = new Date(nowMs).toISOString().slice(0, 10), alerts = stat.alerts || (stat.alerts = {});
      const usdOf = { eth: balances.eth && !balances.eth.error ? Number(BigInt(balances.eth.usdtUnits || '0') / 10000n) : null, btc: balances.btc && !balances.btc.error && require('./btcCheck').price(nowMs) ? require('./btc').centsFor(balances.btc.sats, require('./btcCheck').price(nowMs).usdPerBtcCents) : null };
      for (const [k, cents] of Object.entries(usdOf)) {
        if (cents === null) continue;
        if (cents < LIMITS.walletLowCents && alerts['low:' + k] !== day) { alerts['low:' + k] = day; alert(db, 'wallet_low', 'An automatic payout wallet is low', 'The ' + CHAINS[k].label + ' payout wallet holds about ' + usd(cents) + ' (test funds). Top it up, up to ' + usd(LIMITS.walletMaxCents) + '.'); changed = true; }
        if (cents > LIMITS.walletMaxCents && alerts['high:' + k] !== day) { alerts['high:' + k] = day; alert(db, 'wallet_high', 'An automatic payout wallet holds too much', 'The ' + CHAINS[k].label + ' payout wallet holds about ' + usd(cents) + ', above the ' + usd(LIMITS.walletMaxCents) + ' limit for the testing phase. Move the excess back.'); changed = true; }
      }
    }
    const st = settings(db);
    // Addresses the signer has not seen yet start their 24-hour clock there too.
    const regs = [];
    for (const u of db.users || []) for (const d of u.payoutDestinations || []) {
      const ch = chainOf(d.provider);
      if (!ch || !c[ch] || !d.verifiedAt || d.removedAt || d.signerRegisteredAt) continue;
      if (regs.length < 25) regs.push({ userId: u.id, destId: d.id, chain: ch, address: d.account });
    }
    // Payouts already under way.
    const flight = withdrawals(db).filter((w) => w.autoPayout && !w.manualPayout && ((w.status === 'approved' && w.autoPayout.state === 'signing') || (w.status === 'processing' && (['signing', 'sent'].includes(w.autoPayout.state) || (['reverted', 'voided'].includes(w.autoPayout.state) && w.autoPayout.signerState !== w.autoPayout.state)))));
    // New payouts: one per chain, only while on, untripped, the signer healthy and running.
    const picks = [];
    if (st.enabled && !st.tripped && health && !health.stopped) {
      for (const chain of Object.keys(CHAINS)) {
        if (!c[chain] || flight.some((w) => w.autoPayout.chain === chain)) continue;
        const queue = withdrawals(db).filter((w) => w.status === 'approved' && !w.manualPayout && (!w.autoPayout || ['review', 'waiting', 'approved', 'blocked'].includes(w.autoPayout.state))).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
        for (const w of queue) {
          const el = eligibility(db, w, nowMs);
          if (el.chain !== chain) continue;
          const ap = w.autoPayout || {};
          const approved = ap.state === 'approved' && ap.approval;
          const next = el.block ? { state: 'blocked', why: el.block } : el.wait ? { state: approved ? 'approved' : 'waiting', why: el.wait } : el.reasons.length && !approved ? { state: 'review', why: '' } : null;
          if (next) {
            const view = { state: next.state, reasons: el.reasons, why: next.why };
            if (JSON.stringify([ap.state, ap.reasons, ap.why]) !== JSON.stringify([view.state, view.reasons, view.why])) { w.autoPayout = { ...ap, ...view, chain, checkedAt: new Date(nowMs).toISOString() }; changed = true; if (next.state === 'review' && ap.state !== 'review') alert(db, 'review', 'A withdrawal waits for your decision', 'Withdrawal ' + w.id + ' (' + usd(w.amountCents) + ') was not sent automatically: ' + el.reasons.join(' ') + ' Approve it in Admin → Finance → Automatic payouts, or pay it by hand.'); }
            continue;
          }
          // Ready: the amount is fixed here and never changes for this withdrawal.
          const { dest } = destOf(db, w);
          let sats = null, usdPerBtcCents = null;
          if (chain === 'btc') {
            const p = require('./btcCheck').price(nowMs), lock = w.btc && Number.isSafeInteger(w.btc.sats) && Date.parse(w.btc.lockedUntil) > nowMs ? w.btc : null;
            if (!lock && !p) { const why = 'The Bitcoin price is not available; it waits.'; if (ap.why !== why) { w.autoPayout = { ...ap, state: 'waiting', why, chain }; changed = true; } continue; }
            sats = lock ? lock.sats : require('./btc').satsFor(w.payoutCents, p.usdPerBtcCents); usdPerBtcCents = lock ? lock.usdPerBtcCents : p.usdPerBtcCents;
            if (!lock) notify(db, w.userId, 'wallet', 'Bitcoin amount updated', 'Your withdrawal of ' + usd(w.payoutCents) + ' is being paid as ' + require('./btc').btcText(sats) + ' BTC at today\'s price. The dollar amount is unchanged.', '/wallet#real-money');
          }
          w.autoPayout = { ...ap, chain, state: 'signing', requestId: crypto.randomBytes(8).toString('hex'), address: dest.account, payoutCents: w.payoutCents, amountCents: w.amountCents, ...(chain === 'btc' ? { sats, usdPerBtcCents } : {}), startedAt: new Date(nowMs).toISOString(), approvedBy: approved ? ap.approval.by : 'automatic', reasons: el.reasons, why: '' };
          log(db, null, 'signing_requested', w, { chain, approvedBy: w.autoPayout.approvedBy, address: dest.account });
          picks.push(w.id); flight.push(w); changed = true;
          break;
        }
      }
    }
    if (changed) saveDb(db);
    const snapshot = flight.map((w) => JSON.parse(JSON.stringify({ id: w.id, userId: w.userId, status: w.status, createdAt: w.createdAt, payoutCents: w.payoutCents, amountCents: w.amountCents, autoPayout: w.autoPayout })));
    return { regs, flight: snapshot, st, stopSignerNow: !st.enabled && st.stopRequestedAt && !st.signerStopSentAt && health && !health.stopped, startCode: st.enabled && st.startCode && st.startCodeUntil > nowMs && health?.stopped ? st.startCode : null };
  });

  // Step 2 (network): tell the signer to stop or start, register addresses.
  const results = { regs: [], bumps: [], cancels: [], states: [], broadcasts: [], signerSync: [] };
  if (work.stopSignerNow) { try { await S('POST', '/v1/stop', { reason: work.st.stopReason || work.st.tripped?.reason || 'stopped on the website' }); results.stopSent = true; } catch (e) { report.errors.push('stop: ' + scrub(e)); } }
  if (work.startCode) { try { const r = await S('POST', '/v1/start', { approvalCode: work.startCode }); results.started = r.status === 200 ? 'ok' : r.json?.message || 'refused'; } catch (e) { report.errors.push('start: ' + scrub(e)); } }
  for (const r of work.regs) { try { const x = await S('POST', '/v1/addresses', { userRef: r.userId, chain: r.chain, address: r.address }); if (x.status === 200) results.regs.push({ ...r, at: x.json.firstSeenAt }); } catch {} }
  // Step 3 (network): sign, broadcast, check the chain.
  for (const f of work.flight) {
    const ap = f.autoPayout;
    try {
      if (ap.state === 'signing') {
        const code = ap.approval?.code && ap.approval.codeUntil > nowMs ? ap.approval.code : undefined;
        const r = await S('POST', '/v1/payouts', { withdrawalId: f.id, userRef: f.userId, chain: ap.chain, to: ap.address, payoutCents: ap.payoutCents, amountCents: ap.amountCents, ...(ap.chain === 'btc' ? { sats: ap.sats } : {}), ...(code ? { approvalCode: code } : {}) });
        // Applied and saved in the queue first: the money is in payout:in_flight before anything
        // is broadcast. Only then does this run broadcast it.
        const after = await security.serialize(async () => { const db = loadDb(); const out = applySigned(db, f.id, r, nowMs); if (out.changed) saveDb(db); return out.ap; });
        if (after) report.signed++;
        if (!after || after.state !== 'sent') continue;
        f.autoPayout = after;
      }
      if (!['sent', 'reverted', 'voided'].includes(f.autoPayout.state)) continue;
      const cur = f.autoPayout;
      // An owner cancellation.
      if (cur.state === 'sent' && cur.cancelRequest?.code && cur.cancelRequest.codeUntil > nowMs && !(cur.attempts || []).some((a) => a.kind === 'cancel')) {
        const x = await S('POST', '/v1/payouts/' + f.id + '/cancel', { approvalCode: cur.cancelRequest.code });
        results.cancels.push({ id: f.id, status: x.status, json: x.json });
        if (x.status === 200) cur.attempts = x.json.attempts;
      }
      // Broadcast every transaction not yet broadcast, and the latest one again while it is pending.
      const sent = new Set(cur.broadcasted || []);
      const latest = cur.attempts[cur.attempts.length - 1];
      for (const a of cur.attempts) {
        if (sent.has(a.txid) && a !== latest) continue;
        if (!sent.has(a.txid) && !work.st.enabled && a.kind !== 'cancel' && !cur.everBroadcast) continue; // stopped: nothing new goes out
        const b = await broadcast(c, cur.chain, a.raw, fetchImpl);
        results.broadcasts.push({ id: f.id, txid: a.txid, ok: b.ok, errors: b.errors });
      }
      const cs = await chainState(c, f, fetchImpl);
      results.states.push({ id: f.id, cs });
      // A fee bump for a payout that has waited too long (same nonce or coins).
      if (cs.state === 'pending' && latest.kind !== 'cancel' && !cs.confirmations && (cur.attempts || []).length < MAX_ATTEMPTS && nowMs - Date.parse(cur.lastAttemptAt || cur.startedAt) > BUMP_AFTER_MS[cur.chain] && work.st.enabled) {
        const bmp = await S('POST', '/v1/payouts/' + f.id + '/bump');
        results.bumps.push({ id: f.id, status: bmp.status, json: bmp.json });
        if (bmp.status === 200) { const nb = bmp.json.latest; const b = await broadcast(c, cur.chain, nb.raw, fetchImpl); results.broadcasts.push({ id: f.id, txid: nb.txid, ok: b.ok, errors: b.errors }); cur.attempts = bmp.json.attempts; }
      }
      if (['paid', 'voided', 'reverted'].includes(cs.state)) {
        const sy = await S('POST', '/v1/payouts/' + f.id + '/sync').catch(() => null);
        if (sy?.status === 200) results.signerSync.push({ id: f.id, state: sy.json.state, outcome: sy.json.outcome });
      }
    } catch (e) { report.errors.push(f.id + ': ' + scrub(e)); }
  }
  let ethCents = null;
  if (results.states.some((x) => x.cs.feeWei !== undefined)) { try { ethCents = await ethPriceCents({ fetchImpl, nowMs }); } catch (e) { report.errors.push('ETH price: ' + scrub(e)); } }

  // Step 4 (in the queue): apply what was learned.
  await security.serialize(async () => {
    const db = loadDb();
    let changed = false;
    const st = settings(db);
    if (results.stopSent) { setSettings(db, { signerStopSentAt: new Date(nowMs).toISOString() }); changed = true; }
    if (work.startCode) { setSettings(db, { startCode: null, startCodeUntil: null }); changed = true; if (results.started !== 'ok' && results.started) alert(db, 'start_refused', 'The payout signer did not start', 'The signer refused to start: ' + results.started); }
    for (const r of results.regs) { const u = (db.users || []).find((x) => x.id === r.userId); const d = (u?.payoutDestinations || []).find((x) => x.id === r.destId); if (d && !d.signerRegisteredAt) { d.signerRegisteredAt = r.at; changed = true; } }
    const W = (id) => withdrawals(db).find((x) => x.id === id);
    for (const x of results.cancels) {
      const w = W(x.id); if (!w?.autoPayout) continue;
      if (x.status === 200) { w.autoPayout.attempts = x.json.attempts; log(db, null, 'cancel_signed', w, { txid: x.json.latest.txid }); }
      else log(db, null, 'cancel_refused', w, { code: x.json?.error }, x.json?.message || '');
      if (w.autoPayout.cancelRequest) delete w.autoPayout.cancelRequest.code;
      changed = true;
    }
    for (const x of results.bumps) {
      const w = W(x.id); if (!w?.autoPayout || x.status !== 200) continue;
      w.autoPayout.attempts = x.json.attempts; w.autoPayout.lastAttemptAt = x.json.latest.at || now();
      log(db, null, 'fee_bumped', w, { txid: x.json.latest.txid }); changed = true;
    }
    for (const b of results.broadcasts) {
      const w = W(b.id); if (!w?.autoPayout) continue;
      const ap = w.autoPayout;
      if (b.ok && !(ap.broadcasted || []).includes(b.txid)) { ap.broadcasted = [...(ap.broadcasted || []), b.txid]; if (!ap.everBroadcast) { ap.everBroadcast = new Date(nowMs).toISOString(); notify(db, w.userId, 'wallet', 'Withdrawal on its way', 'Your withdrawal of ' + usd(w.payoutCents) + ' is on its way. It shows as paid once the network has confirmed it.', '/wallet#real-money'); } changed = true; report.broadcast++; }
      if (!b.ok && ap.broadcastError !== b.errors.join('; ')) { ap.broadcastError = b.errors.join('; ').slice(0, 300); changed = true; }
    }
    for (const { id: wid, cs } of results.states) {
      const w = W(wid); if (!w?.autoPayout || w.status !== 'processing') continue;
      const ap = w.autoPayout;
      const v = { state: cs.state, reason: cs.reason || '', confirmations: cs.confirmations || 0, txid: cs.attempt?.txid || null };
      if (JSON.stringify(ap.verification) !== JSON.stringify(v)) { ap.verification = v; changed = true; }
      if (cs.state === 'mismatch') { trip(db, 'A signed payout does not match on the chain (' + w.id + '): ' + cs.reason, nowMs); changed = true; continue; }
      if (cs.state === 'paid' && ap.state === 'sent') {
        const feeCents = ap.chain === 'eth' ? (ethCents !== null ? weiToCents(cs.feeWei, ethCents) : null) : require('./btc').centsFor(cs.feeSats, ap.usdPerBtcCents);
        if (feeCents === null) { ap.why = 'Paid on the chain; waiting for the ETH price to book the network fee.'; changed = true; continue; }
        const r = cash.applyPayoutResult(db, w, 'paid', 'auto', { actualFeeCents: feeCents, payoutRef: cs.attempt.txid, extraRefs: { verification: 'verified_onchain', mode: 'automatic', network: config().network, asset: CHAINS[ap.chain].asset, confirmations: cs.confirmations, ...(ap.chain === 'btc' ? { sats: ap.sats, feeSats: cs.feeSats } : { feeWei: String(cs.feeWei) }) } });
        if (r.error) { ap.why = r.error; changed = true; continue; }
        Object.assign(ap, { state: 'paid', txid: cs.attempt.txid, paidAt: now(), networkFeeCents: feeCents, confirmations: cs.confirmations });
        log(db, null, 'paid', w, { txid: ap.txid, confirmations: cs.confirmations, networkFeeCents: feeCents });
        changed = true; report.paid++;
        continue;
      }
      if (['voided', 'reverted'].includes(cs.state) && ap.state === 'sent') {
        ap.state = cs.state; ap.outcome = { txid: cs.attempt.txid, confirmations: cs.confirmations, at: now() };
        log(db, null, cs.state, w, { txid: cs.attempt.txid });
        alert(db, cs.state, cs.state === 'voided' ? 'An automatic payout was cancelled' : 'An automatic payout failed on the chain', 'Withdrawal ' + w.id + ' (' + usd(w.payoutCents) + '): ' + (cs.state === 'voided' ? 'the cancellation is confirmed; nothing was paid.' : 'the transfer failed on the chain (' + (cs.reason || '') + '); nothing was paid.') + ' Return the money to the player in Admin → Finance → Automatic payouts, or approve it again once fixed.');
        changed = true;
      }
      if (cs.state === 'pending' && !ap.stuckAlerted && nowMs - Date.parse(ap.startedAt) > STUCK_ALERT_MS) { ap.stuckAlerted = new Date(nowMs).toISOString(); alert(db, 'slow', 'An automatic payout is not confirmed', 'Withdrawal ' + w.id + ' is not confirmed after 6 hours (' + (cs.reason || '') + '). Fee bumps are automatic up to ' + MAX_ATTEMPTS + ' transactions; you can also cancel it.'); changed = true; }
    }
    for (const sy of results.signerSync) { const w = W(sy.id); if (w?.autoPayout && w.autoPayout.signerState !== sy.state) { w.autoPayout.signerState = sy.state; w.autoPayout.signerOutcome = sy.outcome; changed = true; } }
    // Approval codes never outlive their two minutes.
    for (const w of withdrawals(db)) {
      if (w.autoPayout?.approval?.code && w.autoPayout.approval.codeUntil <= nowMs) { delete w.autoPayout.approval.code; changed = true; }
      if (w.autoPayout?.cancelRequest?.code && w.autoPayout.cancelRequest.codeUntil <= nowMs) { delete w.autoPayout.cancelRequest.code; changed = true; }
    }
    if (st.startCode && st.startCodeUntil <= nowMs) { setSettings(db, { startCode: null, startCodeUntil: null }); changed = true; }
    if (changed) saveDb(db);
  });
  return report;
}

// ---------------- what the player sees ----------------
function playerStatus(w, nowMs = Date.now()) {
  const ap = w.autoPayout;
  if (!ap) return null;
  const n = NETWORKS[config().network] || NETWORKS.testnet;
  const link = ap.txid || ap.verification?.txid ? (n[ap.chain]?.explorer ? n[ap.chain].explorer + (ap.txid || ap.verification.txid) : null) : null;
  const need = ap.chain === 'eth' ? 12 : 3;
  if (w.status === 'completed' && ap.state === 'paid') return { text: 'paid', link, txid: ap.txid };
  if (w.status === 'processing' && ap.state === 'sent' && ap.everBroadcast) return { text: 'sent, waiting for network confirmations (' + Math.min(need, ap.verification?.confirmations || 0) + ' of ' + need + ')', link, txid: ap.verification?.txid || null };
  if (['signing', 'sent'].includes(ap.state)) return { text: 'being sent' };
  if (['voided', 'reverted'].includes(ap.state)) return { text: 'being checked' };
  return null;
}

module.exports = { LIMITS, CHAINS, NETWORKS, config, setupProblem, configured, methodOn, btcNetwork, ownWallets, isOwnWallet, settings, switchOn, stop, trip, eligibility, autoTotals, approve, cancel, returnToPlayer, run, kick, playerStatus, signerHeaders, weiToCents };
