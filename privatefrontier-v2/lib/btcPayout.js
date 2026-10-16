// Manual BTC payouts (owner decision, October 2026). Players can be paid Real Money winnings in
// Bitcoin (Bitcoin mainnet) instead of USDT (ERC-20); the owner sends each payout by hand from the
// payout wallet (Phantom). Nothing is ever sent automatically. The manual USDT payouts in
// lib/cash.js are unchanged and separate.
//
// The rate. Winnings are in dollars; the BTC amount is the payout in dollars at the BTC price:
//   - The Wallet shows the BTC amount at a price read from two or more sources that must agree
//     (lib/btcCheck.js). The page carries a signed quote of that price, valid 10 minutes
//     (QUOTE_MS); after that the player is asked to confirm the new amount.
//   - The confirmed BTC amount is locked for BTC_RATE_LOCK_HOURS (default 24) after the request.
//     A payout the owner starts within the lock sends exactly that amount.
//   - If the lock has run out when the owner starts it, the payout job prices it again (the player's
//     dollars stay the same), tells the player the new BTC amount, and only then shows the owner what
//     to send. Once shown, the amount is fixed for that payout.
// Fees: the $2 + 5% withdrawal fee, limits, holds, reserves and country rules are the same as for
// every withdrawal (lib/cash.js); the Bitcoin network fee is paid by TokenBlox, read from the
// transaction itself and booked as its cost.
//
// The payout. 1. Start (owner, two-step code): the money moves to payout:in_flight and the player
// can no longer cancel. One BTC payout is open at a time. 2. The owner sends exactly the BTC shown
// to the player's saved address from the payout wallet and records the transaction id.
// 3. The payout job marks it paid only when both Bitcoin APIs show it confirmed and correct
// (lib/btcCheck.js checkClaim). A replaced (RBF) or double-spent transaction is rejected once a
// conflicting transaction is confirmed; the owner then records the transaction that really paid.
// Nothing is ever refunded because a transaction is missing or slow.
// 4. "Not sent" is never refunded automatically (owner review, October 2026): on-chain checks
// cannot rule out every unknown or privately broadcast payout. The job only gathers evidence:
// every coin the payout wallet held when "not sent" was first checked (and every input of every
// recorded attempt) spent by a transaction with BTC_MIN_CONFIRMATIONS confirmations on both APIs,
// nothing from the payout wallet, no recorded attempt and no payment of exactly this amount
// reaching the player, and no payout wallet coins sent anywhere unexplained, seen in two checks
// five minutes apart, at least 30 minutes after the request. In practice the owner sends everything
// in the payout wallet to the wallet's own address (or it was empty). With that evidence the
// withdrawal waits for the owner ("review"), the money stays held and the owners are alerted.
// Without it the money stays held too. 5. Only the owner returns the money (refundNotSent, with a
// fresh two-step code), and only while the latest check still shows that evidence (REVIEW_FRESH_MS),
// at least REVIEW_MIN_MS after "not sent", for the evidence the owner looked at, with the exact
// sentence and a reason. It is booked once. 6. For 30 days after a refund the job watches for
// Bitcoin reaching the player; if it appears, the player gets a payment hold and the owners are
// alerted.
const crypto = require('crypto');
const { id, now, audit, notify } = require('./store');
const btc = require('./btc');
const btcCheck = require('./btcCheck');

const usd = (c) => '$' + (Number(c || 0) / 100).toFixed(2);
const QUOTE_MS = 10 * 60000;
const PROOF_GAP_MS = 5 * 60000;
const REVIEW_MIN_MS = 24 * 3600000;   // the earliest the owner can return the money after "not sent"
const REVIEW_FRESH_MS = 15 * 60000;   // the evidence must come from a check this recent
const refundSentence = (w) => 'No Bitcoin was sent for ' + w.id;
const WATCH_AFTER_REFUND_MS = 30 * 86400000;
const STUCK_ALERT_MS = 6 * 3600000;
const withdrawals = (db) => { const f = require('./financeAdmin').ensure(db); if (!Array.isArray(f.withdrawals)) f.withdrawals = []; return f.withdrawals; };
const isBtc = (w) => w?.manualPayout?.asset === 'BTC';

// ---------------- the quote the Wallet shows ----------------
const key = () => require('./security').derivedKey('btc-quote-v1');
const sign = (s) => crypto.createHmac('sha256', key()).update(s).digest('base64url');
function issueQuote(user, nowMs = Date.now()) {
  const p = btcCheck.price(nowMs);
  if (!p) return null;
  const body = Buffer.from(JSON.stringify({ u: user.id, p: p.usdPerBtcCents, t: nowMs })).toString('base64url');
  return { token: body + '.' + sign(body), usdPerBtcCents: p.usdPerBtcCents, quotedAt: nowMs, expiresAt: nowMs + QUOTE_MS };
}
function readQuote(user, token, nowMs = Date.now()) {
  const [body, mac] = String(token || '').split('.');
  if (!body || !mac) return { error: 'The Bitcoin price for this withdrawal is missing. Reload the page and confirm again.' };
  const want = sign(body);
  if (mac.length !== want.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(want))) return { error: 'The Bitcoin price for this withdrawal could not be checked. Reload the page and confirm again.' };
  let q; try { q = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return { error: 'The Bitcoin price for this withdrawal could not be checked. Reload the page and confirm again.' }; }
  if (q.u !== user.id || !Number.isSafeInteger(q.p) || q.p <= 0 || !Number.isSafeInteger(q.t)) return { error: 'The Bitcoin price for this withdrawal could not be checked. Reload the page and confirm again.' };
  if (nowMs - q.t > QUOTE_MS || q.t > nowMs + 60000) return { error: 'The Bitcoin price shown has expired (prices are held for 10 minutes). Check the new BTC amount and confirm again.' };
  return { usdPerBtcCents: q.p, quotedAt: q.t };
}
// The locked BTC amount for a withdrawal request (stored on the withdrawal as w.btc).
function lockFor(quote, payoutCents, nowMs = Date.now()) {
  const sats = btc.satsFor(payoutCents, quote.usdPerBtcCents);
  return { usdPerBtcCents: quote.usdPerBtcCents, sats, quotedAt: new Date(quote.quotedAt).toISOString(), lockedAt: new Date(nowMs).toISOString(), lockedUntil: new Date(nowMs + btcCheck.rateLockMs()).toISOString() };
}

// ---------------- owner actions (two-step code checked by the route) ----------------
function check(db, actor, withdrawalId, status) {
  if (!require('./roles').isOwner(actor)) return { error: 'Only the owner records manual payouts.' };
  if (!btcCheck.configured()) return { error: 'Bitcoin payouts need on-chain verification: ' + btcCheck.setupProblem() };
  if (status === 'approved' && !btcCheck.enabled()) return { error: 'Bitcoin payouts are not switched on (PAYOUTS_MANUAL_BTC).' };
  const w = withdrawals(db).find((x) => x.id === withdrawalId);
  if (!w) return { error: 'Withdrawal not found.' };
  if (w.userId === actor.id) return { error: 'You cannot pay out your own withdrawal.' };
  if (w.status !== status) return { error: 'This withdrawal is ' + w.status.replace(/_/g, ' ') + ', not ' + status + '.' };
  if (status !== 'approved' && !isBtc(w)) return { error: 'This payout is not a Bitcoin payout.' };
  return { w };
}
function log(db, actor, action, w, detail = {}, reason = '') {
  audit(db, { actorUserId: actor?.id || null, action: 'withdrawal_btc_' + action, targetType: 'withdrawal', targetId: w.id, after: { status: w.status, payoutCents: w.payoutCents, sats: w.manualPayout?.sats ?? null, ...detail }, reason });
  require('./security').logEvent(db, { type: 'finance_btc_payout_' + action, severity: 'high', userId: w.userId, detail: (actor ? '@' + actor.username : 'The payout check') + ' ' + action.replace(/_/g, ' ') + ' BTC payout ' + w.id + ' (' + usd(w.payoutCents) + ')' });
}
const lockValid = (w, nowMs) => w.btc && Number.isSafeInteger(w.btc.sats) && Date.parse(w.btc.lockedUntil) > nowMs;
function start(db, actor, withdrawalId, nowMs = Date.now()) {
  const c = check(db, actor, withdrawalId, 'approved'); if (c.error) return c;
  const w = c.w, cash = require('./cash');
  if (cash.exitOpen(db).error) return { error: cash.exitOpen(db).error };
  const user = (db.users || []).find((u) => u.id === w.userId);
  const dest = (user?.payoutDestinations || []).find((d) => d.id === w.destinationId && d.verifiedAt && !d.removedAt && d.provider === 'manual_btc');
  if (!dest) return { error: 'The player\'s Bitcoin address changed or is missing since this withdrawal was requested. Reject it (the money goes back to the player) and ask them to request again.' };
  if (btc.addressProblem(dest.account)) return { error: 'The saved address is not a valid Bitcoin address. Reject this withdrawal.' };
  if (btcCheck.fromAddresses().includes(btc.normalize(dest.account))) return { error: 'The player\'s address is the payout wallet itself. Reject this withdrawal.' };
  if (!w.btc) return { error: 'This withdrawal has no Bitcoin amount (it was requested for another payout method). Reject it and ask the player to request again.' };
  const blocked = cash.payoutBlocker(db, w); if (blocked) return { error: blocked };
  if (w.autoPayout?.state === 'signing') return { error: 'This withdrawal is being signed for an automatic payout right now.' };
  const busy = withdrawals(db).find((x) => x.id !== w.id && x.status === 'processing' && isBtc(x));
  if (busy) return { error: 'Another Bitcoin payout (' + busy.id + ') is not resolved yet. Finish it first: it must be confirmed on Bitcoin, or returned by you after the "not sent" checks.' };
  cash.markProcessing(db, w);
  w.payoutProvider = 'manual_btc';
  const locked = lockValid(w, nowMs);
  w.manualPayout = { asset: 'BTC', network: 'bitcoin', address: btc.normalize(dest.account), startedBy: actor.id, startedAt: new Date(nowMs).toISOString(), phase: locked ? 'send' : 'preparing', ...(locked ? { sats: w.btc.sats, amountBtc: btc.btcText(w.btc.sats), usdPerBtcCents: w.btc.usdPerBtcCents, rateFrom: 'request' } : {}) };
  log(db, actor, 'started', w, { address: w.manualPayout.address, rateFrom: locked ? 'request' : 'repricing' });
  return { ok: true, withdrawal: w, preparing: !locked };
}
const txidUsed = (db, w, txid) => withdrawals(db).some((x) => x.id !== w.id && [x.manualPayout?.txHash, x.manualPayout?.claim?.txHash, ...(x.manualPayout?.attempts || []).map((a) => a.txHash)].some((h) => String(h || '').toLowerCase() === txid));
function confirm(db, actor, withdrawalId, { txid } = {}) {
  const c = check(db, actor, withdrawalId, 'processing'); if (c.error) return c;
  const w = c.w, mp = w.manualPayout;
  if (mp.phase !== 'send' || !Number.isSafeInteger(mp.sats)) return { error: 'This payout is still being priced. Do not send anything until it shows the exact BTC amount.' };
  const t = String(txid || '').trim().toLowerCase();
  if (!btcCheck.TXID.test(t)) return { error: 'Enter the Bitcoin transaction id: 64 letters and digits (no 0x).' };
  if (txidUsed(db, w, t)) return { error: 'That transaction is already recorded for another payout.' };
  const replaced = mp.claim?.txHash || null;
  mp.claim = { txHash: t, by: actor.id, at: now() };
  mp.verification = { state: 'pending', since: now(), reason: 'Waiting for the payout check to read the transaction from Bitcoin.' };
  mp.attempts = [...(mp.attempts || []).filter((a) => a.txHash !== t), { txHash: t, status: 'recorded', inputs: (mp.attempts || []).find((a) => a.txHash === t)?.inputs || [], at: now(), by: actor.id }];
  const withdrewNotSent = mp.notSent && !mp.notSent.refundedAt ? mp.notSent : null;
  if (withdrewNotSent) delete mp.notSent;
  log(db, actor, replaced ? 'claim_replaced' : 'claimed', w, { txid: t, ...(replaced ? { replacedTxid: replaced } : {}), ...(withdrewNotSent ? { withdrewNotSentFrom: withdrewNotSent.at } : {}) });
  return { ok: true, withdrawal: w, pending: true };
}
function fail(db, actor, withdrawalId, reason) {
  const c = check(db, actor, withdrawalId, 'processing'); if (c.error) return c;
  const w = c.w, mp = w.manualPayout;
  const why = String(reason || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (why.length < 10) return { error: 'Write why nothing was sent (at least 10 characters).' };
  if (mp.claim) return { error: 'A transaction is recorded for this payout and is being checked on Bitcoin. "Not sent" is possible only if that check rejects it.' };
  const previous = mp.notSent || null;
  mp.notSent = { ...(previous || {}), by: actor.id, at: previous?.at || now(), why: why.slice(0, 300), state: 'checking', reason: 'Waiting for the payout check to look at Bitcoin.', provenAt: null, provenKey: null, lastProvenAt: null };
  log(db, actor, previous ? 'not_sent_updated' : 'not_sent_requested', w, { previousState: previous?.state || null }, why);
  return { ok: true, withdrawal: w, pending: true };
}
// The owner returns a "not sent" payout to the player (owner + fresh two-step code, checked by the
// route). Every condition is checked here; any doubt keeps the money held.
function refundNotSent(db, actor, withdrawalId, { sentence, reason, evidence } = {}, nowMs = Date.now()) {
  const c = check(db, actor, withdrawalId, 'processing'); if (c.error) return c;
  const w = c.w, mp = w.manualPayout, ns = mp.notSent;
  if (mp.claim) return { error: 'A transaction is recorded for this payout and is being checked on Bitcoin. Nothing can be returned while it is checked.' };
  if (!ns || ns.refundedAt) return { error: 'There is no "Not sent" request waiting for your decision.' };
  if (ns.state !== 'review') return { error: 'The Bitcoin checks do not show that nothing can still be paid (' + String(ns.reason || ns.state) + '). The money stays held.' };
  if (ns.checkError) return { error: 'The last Bitcoin check failed (' + String(ns.checkError).slice(0, 200) + '). Nothing can be returned until a new check succeeds.' };
  const earliest = Date.parse(ns.at) + REVIEW_MIN_MS;
  if (!(nowMs >= earliest)) return { error: 'The money can be returned at the earliest ' + Math.round(REVIEW_MIN_MS / 3600000) + ' hours after "Not sent" (from ' + new Date(earliest).toISOString() + '), so that a payout broadcast late still shows up first.' };
  if (!ns.lastProvenAt || nowMs - Date.parse(ns.lastProvenAt) > REVIEW_FRESH_MS) return { error: 'The last Bitcoin check that showed nothing was paid is older than ' + Math.round(REVIEW_FRESH_MS / 60000) + ' minutes. Wait for the next check (every minute) and try again.' };
  if (!ns.provenKey || String(evidence || '') !== ns.provenKey) return { error: 'What Bitcoin shows changed since you opened this page. Reload it and check again.' };
  if (String(sentence || '').trim() !== refundSentence(w)) return { error: 'Type the sentence exactly: ' + refundSentence(w) };
  const why = String(reason || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (why.length < 20) return { error: 'Write what you checked (at least 20 characters), for example the payout wallet\'s history in Phantom.' };
  const r = require('./cash').applyPayoutResult(db, w, 'failed', 'manual');
  if (r.error) return { error: r.error };
  const at = new Date(nowMs).toISOString();
  Object.assign(ns, { state: 'refunded', refundedAt: at, refundedBy: actor.id, decision: { by: actor.id, at, reason: why.slice(0, 500), evidence: ns.provenKey, lastProvenAt: ns.lastProvenAt, reviewSince: ns.reviewSince || null, coins: (ns.snapshot || []).length } });
  Object.assign(mp, { failedBy: actor.id, failedAt: at, failReason: ns.why });
  log(db, actor, 'not_sent_refunded', w, { evidence: ns.provenKey, coins: (ns.snapshot || []).length, lastProvenAt: ns.lastProvenAt }, why);
  return { ok: true, withdrawal: w };
}

// ---------------- the payout job ----------------
const attemptInputs = (mp) => [...new Set((mp.attempts || []).flatMap((a) => a.inputs || []))];
// The amounts this payout could have been sent as (the one shown to the owner, and the one locked
// at the request): a payment of exactly one of them to the player, from anywhere, may be it.
const payoutAmounts = (w) => [...new Set([w.manualPayout?.sats, w.btc?.sats].filter((x) => Number.isSafeInteger(x) && x > 0))];
function rejectClaim(db, w, reason, detail = {}) {
  const mp = w.manualPayout;
  const a = (mp.attempts || []).find((x) => x.txHash === mp.claim.txHash); if (a) a.status = detail.replaced ? 'replaced' : 'rejected';
  mp.rejectedClaims = [...(mp.rejectedClaims || []), { ...mp.claim, rejectedAt: now(), reason }].slice(-10);
  delete mp.claim;
  mp.verification = { state: 'rejected', at: now(), reason };
  log(db, null, 'claim_rejected', w, detail, reason);
  require('./economy').alertOwners(db, 'finance_btc_payout_rejected', 'A Bitcoin payout did not check out', 'Withdrawal ' + w.id + ' (' + usd(w.payoutCents) + '): ' + reason + ' Record the right transaction, or "Not sent" if nothing was sent.');
}
function complete(db, w, result) {
  const mp = w.manualPayout, claim = mp.claim, d = result.detail;
  const feeCents = btc.centsFor(d.fee, mp.usdPerBtcCents);
  const r = require('./cash').applyPayoutResult(db, w, 'paid', 'manual', { actualFeeCents: feeCents, payoutRef: claim.txHash, extraRefs: { verification: 'verified_onchain', network: 'bitcoin', asset: 'BTC', sats: mp.sats, usdPerBtcCents: mp.usdPerBtcCents, feeSats: d.fee } });
  if (r.error) return false;
  const a = (mp.attempts || []).find((x) => x.txHash === claim.txHash); if (a) a.status = 'paid';
  Object.assign(mp, { txHash: claim.txHash, networkFeeSats: d.fee, networkFeeCents: feeCents, confirmedBy: claim.by, confirmedAt: now(), verification: { state: 'verified_onchain', at: now(), reason: result.reason, confirmations: d.confirmations, blockHash: d.blockHash, blockHeight: d.blockHeight } });
  delete mp.claim;
  log(db, null, 'verified', w, { txid: mp.txHash, feeSats: d.fee, confirmations: d.confirmations });
  return true;
}
// One run: prices payouts whose lock ran out, checks claims and "not sent" requests, watches
// refunded addresses. Reads Bitcoin outside the request queue, applies the answers inside it.
let running = false;
async function verify(loadDb, saveDb, opts = {}) {
  if (running) return 0;
  running = true;
  try { return await verifyOnce(loadDb, saveDb, opts); } finally { running = false; }
}
async function verifyOnce(loadDb, saveDb, { nowMs = Date.now(), fetchImpl = globalThis.fetch } = {}) {
  if (!btcCheck.configured()) return 0;
  const security = require('./security'), cash = require('./cash');
  // The price is kept fresh while Bitcoin payouts are on (the Wallet quotes from it).
  let priceProblem = '';
  if (btcCheck.enabled() || !btcCheck.price(nowMs)) { const p = await btcCheck.refreshPrice({ fetchImpl, nowMs }); if (p.error) priceProblem = p.error; }
  const work = await security.serialize(async () => {
    const all = withdrawals(loadDb());
    const open = all.filter((w) => w.status === 'processing' && isBtc(w));
    return {
      prep: open.filter((w) => w.manualPayout.phase === 'preparing').map((w) => w.id),
      claims: open.filter((w) => w.manualPayout.claim).map((w) => ({ id: w.id, txid: w.manualPayout.claim.txHash, address: w.manualPayout.address, sats: w.manualPayout.sats, notBeforeMs: Date.parse(w.createdAt), inputs: attemptInputs(w.manualPayout) })),
      notSent: open.filter((w) => !w.manualPayout.claim && w.manualPayout.notSent && !w.manualPayout.notSent.refundedAt).map((w) => ({ id: w.id, at: w.manualPayout.notSent.at, address: w.manualPayout.address, sinceMs: Date.parse(w.createdAt), snapshot: w.manualPayout.notSent.snapshot || null, inputs: attemptInputs(w.manualPayout), attempts: (w.manualPayout.attempts || []).map((a) => ({ txid: a.txHash, inputs: a.inputs || [] })), amounts: payoutAmounts(w) })),
      watch: all.filter((w) => w.status === 'failed' && isBtc(w) && w.manualPayout.notSent?.refundedAt && !w.manualPayout.lateTransfer && Date.parse(w.manualPayout.notSent.refundedAt) > nowMs - WATCH_AFTER_REFUND_MS).map((w) => ({ id: w.id, address: w.manualPayout.address, sinceMs: Date.parse(w.createdAt), amounts: payoutAmounts(w) })),
      // Every Bitcoin transaction recorded for any payout: these are explained, all others from the
      // payout wallet that send coins elsewhere are not.
      known: all.filter(isBtc).flatMap((w) => { const mp = w.manualPayout || {}; return [mp.txHash, mp.claim?.txHash, ...(mp.attempts || []).map((a) => a.txHash), ...(mp.rejectedClaims || []).map((r) => r.txHash)]; }).filter(Boolean)
    };
  });
  if (!work.prep.length && !work.claims.length && !work.notSent.length && !work.watch.length) return 0;
  const apis = btcCheck.apiUrls().map((u) => btcCheck.api(u, { fetchImpl }));
  const from = btcCheck.fromAddresses(), minConf = btcCheck.minConfirmations();
  const scrub = (e) => String(e?.message || e).replace(/https?:\/\/\S+/g, '[api]').slice(0, 200);
  let tips = null, tipProblem = '';
  try { tips = []; for (const a of apis) tips.push(await a.tip()); } catch (e) { tips = null; tipProblem = 'Could not read Bitcoin from both APIs: ' + scrub(e); }
  // Every payout wallet transaction (both APIs) back to the oldest request involved.
  const histories = async (sinceMs) => { const out = []; for (const a of apis) { const list = []; for (const addr of from) list.push(...await a.history(addr, sinceMs)); out.push(list); } return out; };
  // Is this coin spent, on both APIs, by the same transaction with enough confirmations?
  const spentDeep = async (op) => {
    const [txid, vout] = op.split(':');
    const s = []; for (const a of apis) s.push(await a.outspend(txid, Number(vout)));
    if (!s.every((x) => x?.spent)) return { ok: false, why: 'unspent' };
    if (s.some((x) => x.txid !== s[0].txid)) return { ok: false, why: 'spent differently on the two APIs' };
    if (!s.every((x) => x.status?.confirmed)) return { ok: false, why: 'spent by an unconfirmed transaction', by: s[0].txid };
    const conf = Math.min(...s.map((x, i) => tips[i] - x.status.block_height + 1));
    return conf >= minConf ? { ok: true, by: s[0].txid } : { ok: false, why: 'spent with ' + conf + ' of ' + minConf + ' confirmations', by: s[0].txid };
  };
  // Claims.
  const claimAnswers = [];
  for (const x of work.claims) {
    let result;
    try {
      if (!tips) throw new Error(tipProblem);
      const txs = []; for (const a of apis) txs.push(await a.tx(x.txid));
      result = btcCheck.checkClaim({ txs, tips, address: x.address, sats: x.sats, fromAddrs: from, notBeforeMs: x.notBeforeMs, minConf });
      // Replaced (RBF) or double-spent: one of its coins is spent for good by another transaction.
      const inputs = result.detail?.inputs || x.inputs;
      if (result.state !== 'verified' && result.state !== 'rejected') for (const op of inputs) {
        const s = await spentDeep(op).catch(() => null);
        if (s?.by && s.by !== x.txid && (s.ok || /confirmations/.test(s.why))) { result = { state: 'rejected', replaced: true, reason: 'Another transaction (' + s.by + ') spent the same coins and is confirmed, so this transaction was replaced or double-spent and can never be mined. If the replacement paid the player, record that transaction.' }; break; }
      }
    } catch (e) { result = { state: 'error', reason: 'Could not read the transaction: ' + scrub(e) }; }
    claimAnswers.push([x, result]);
  }
  // "Not sent".
  const nsAnswers = [];
  for (const x of work.notSent) {
    let result;
    try {
      if (!tips) throw new Error(tipProblem);
      const hist = await histories(x.sinceMs);
      const found = btcCheck.transfersTo(hist, x.address, from, x.sinceMs);
      if (found.length) { nsAnswers.push([x, { state: 'sent', found, reason: 'Bitcoin from the payout wallet reached the player\'s address after the request (' + found.map((f) => f.txid).join(', ') + '). Record that transaction instead.' }]); continue; }
      // Every transaction ever recorded for this payout, rejected ones included: a rejected
      // transaction (for example one spending coins of an address the payout list does not have)
      // can still be mined. If either API still has one that pays the player, nothing is refunded.
      let live = null;
      for (const a of x.attempts) {
        const seen = []; for (const api of apis) seen.push(await api.tx(a.txid));
        const pays = seen.find((t) => t && t.vout.some((o) => btc.normalize(o.scriptpubkey_address || '') === btc.normalize(x.address) && Number(o.value) > 0));
        if (pays) { live = { txid: a.txid, confirmed: Boolean(pays.status?.confirmed) }; break; }
        if (!seen.some(Boolean) && !a.inputs.length) { live = { txid: a.txid, unknown: true }; break; }
      }
      if (live?.unknown) { nsAnswers.push([x, { state: 'unprovable', reason: 'Transaction ' + live.txid + ' was recorded for this payout but has never been read from Bitcoin, so the coins it could spend are unknown. Nothing can be refunded automatically.' }]); continue; }
      if (live) { nsAnswers.push([x, { state: 'sent', found: [live], reason: 'Transaction ' + live.txid + ', recorded for this payout, pays the player and is ' + (live.confirmed ? 'confirmed' : 'still waiting to be mined') + ' on Bitcoin. Nothing is refunded.' }]); continue; }
      // A payment of exactly this payout's amount to the player from any address (a second Phantom
      // address, another wallet): it may be this payout, so nothing is refunded.
      const playerHist = []; for (const api of apis) playerHist.push(await api.history(x.address, x.sinceMs));
      const exact = btcCheck.exactAmountTo(playerHist, x.address, x.amounts, x.sinceMs);
      if (exact.length) { nsAnswers.push([x, { state: 'sent', found: exact, reason: 'The player\'s address received exactly this payout\'s amount after the request (' + exact.map((f) => f.txid).join(', ') + '), possibly from an address the payout wallet list does not have. Record that transaction if it is the payout; nothing is refunded.' }]); continue; }
      // Payout wallet transactions that sent coins anywhere unexplained (change to an address the
      // list does not have, an unrecorded payment): those coins are out of sight, so no proof.
      const odd = btcCheck.unexplained(hist, from, x.address, work.known, x.sinceMs);
      if (odd.length) { nsAnswers.push([x, { state: 'sent', unexplained: odd, found: odd, reason: 'The payout wallet sent Bitcoin to an address that is neither the payout wallet nor a recorded payout (' + odd.map((f) => f.txid + ' → ' + f.to.join(', ')).join('; ') + '). Change may have gone to an address TokenBlox does not watch, so it cannot be proven that nothing can still be paid. Nothing is refunded automatically.' }]); continue; }
      // The coins that a payout could still spend: taken once, at the first check.
      let snapshot = x.snapshot, snapNew = false;
      if (!snapshot) {
        const set = new Set(x.inputs);
        for (const a of apis) for (const addr of from) for (const u of await a.utxos(addr)) set.add(u.txid + ':' + u.vout);
        hist.forEach((list, i) => { for (const t of list) if (!t.status?.confirmed || tips[i] - t.status.block_height + 1 < minConf) for (const v of t.vin) if (from.includes(btc.normalize(v.prevout?.scriptpubkey_address || ''))) set.add(btcCheck.outpoint(v)); });
        snapshot = [...set].sort(); snapNew = true;
        if (snapshot.length > 200) throw new Error('the payout wallet holds more than 200 coins; consolidate it first');
      }
      const open = [];
      const by = [];
      for (const op of snapshot) { const s = await spentDeep(op); if (!s.ok) open.push(op + ' (' + s.why + ')'); else by.push(s.by); }
      result = open.length
        ? { state: 'unproven', snapshot: snapNew ? snapshot : null, reason: open.length + ' of ' + snapshot.length + ' coins the payout wallet held are not yet spent with ' + minConf + ' confirmations. To refund, send everything in the payout wallet to the wallet\'s own address; nothing can be returned before that is confirmed. Waiting: ' + open.slice(0, 3).join('; ') + (open.length > 3 ? '…' : '') }
        : { state: 'proven', snapshot: snapNew ? snapshot : null, key: crypto.createHash('sha256').update(snapshot.join(',') + '|' + [...new Set(by)].sort().join(',')).digest('hex').slice(0, 24), reason: snapshot.length ? 'Every coin the payout wallet held is spent with ' + minConf + ' confirmations and nothing reached the player.' : 'The payout wallet held no coins at the request and nothing reached the player.' };
    } catch (e) { result = { state: 'error', reason: 'Could not check Bitcoin: ' + scrub(e) }; }
    nsAnswers.push([x, result]);
  }
  // Watch after a refund.
  const watchFound = [];
  // Detection only: it finds some payments after the fact (from the payout wallet, or exactly this
  // payout's amount from anywhere) and puts the player on hold; it does not prevent a loss.
  for (const x of work.watch) {
    try {
      const f = btcCheck.transfersTo(await histories(x.sinceMs), x.address, from, x.sinceMs);
      const ph = []; for (const a of apis) ph.push(await a.history(x.address, x.sinceMs));
      for (const e of btcCheck.exactAmountTo(ph, x.address, x.amounts, x.sinceMs)) if (!f.some((y) => y.txid === e.txid)) f.push(e);
      if (f.length) watchFound.push([x, f]);
    } catch {}
  }

  return security.serialize(async () => {
    const db = loadDb();
    let n = 0;
    const W = (wid) => withdrawals(db).find((y) => y.id === wid);
    for (const wid of work.prep) {
      const w = W(wid); if (!w || w.status !== 'processing' || !isBtc(w) || w.manualPayout.phase !== 'preparing') continue;
      const p = btcCheck.price(nowMs);
      if (!p) { const why = 'The Bitcoin price is not available from every source (' + (priceProblem || 'not read yet') + '). Do not send anything yet.'; if (w.manualPayout.prepareProblem !== why) { w.manualPayout.prepareProblem = why; n++; } continue; }
      const sats = btc.satsFor(w.payoutCents, p.usdPerBtcCents);
      Object.assign(w.manualPayout, { sats, amountBtc: btc.btcText(sats), usdPerBtcCents: p.usdPerBtcCents, rateFrom: 'repriced', rateAt: new Date(p.at).toISOString(), rateSources: p.sources, phase: 'send' });
      delete w.manualPayout.prepareProblem;
      log(db, null, 'repriced', w, { requestedSats: w.btc?.sats ?? null, sats, usdPerBtcCents: p.usdPerBtcCents });
      notify(db, w.userId, 'wallet', 'Bitcoin amount updated', 'Your withdrawal of ' + usd(w.payoutCents) + ' is being paid as ' + btc.btcText(sats) + ' BTC at today\'s price (the price you saw was held for ' + Math.round(btcCheck.rateLockMs() / 3600000) + ' hours). The dollar amount is unchanged.', '/wallet#real-money');
      n++;
    }
    for (const [x, result] of claimAnswers) {
      const w = W(x.id); const mp = w?.manualPayout;
      if (!w || w.status !== 'processing' || mp?.claim?.txHash !== x.txid) continue;
      const a = (mp.attempts || []).find((y) => y.txHash === x.txid);
      if (a && result.detail?.inputs && !(a.inputs || []).length) { a.inputs = result.detail.inputs; a.toPlayerSats = result.detail.toPlayerSats; n++; }
      if (result.state === 'verified') { if (complete(db, w, result)) n++; continue; }
      if (result.state === 'rejected') { rejectClaim(db, w, result.reason, { txid: x.txid, replaced: Boolean(result.replaced) }); n++; continue; }
      const before = mp.verification || {};
      if (!mp.stuckAlerted && nowMs - Date.parse(mp.claim.at) > STUCK_ALERT_MS) {
        mp.stuckAlerted = new Date(nowMs).toISOString();
        require('./economy').alertOwners(db, 'finance_btc_payout_slow', 'A Bitcoin payout is still not confirmed', 'Withdrawal ' + w.id + ': transaction ' + x.txid + ' is not confirmed after 6 hours (' + result.reason + '). Do not send it again. If it is stuck, wait or raise its fee by replacing it (RBF) and record the replacement.');
        n++;
      }
      if (before.state === result.state && before.reason === result.reason) continue;
      mp.verification = { state: result.state, since: before.since || now(), checkedAt: now(), reason: result.reason };
      n++;
    }
    for (const [x, result] of nsAnswers) {
      const w = W(x.id); const ns = w?.manualPayout?.notSent;
      if (!w || w.status !== 'processing' || !ns || ns.at !== x.at || ns.refundedAt || w.manualPayout.claim) continue;
      const at = new Date(nowMs).toISOString();
      ns.checkedAt = at; n++;
      if (result.snapshot && !ns.snapshot) { ns.snapshot = result.snapshot; ns.snapshotAt = at; }
      if (result.state === 'sent') {
        const first = ns.state !== 'blocked';
        Object.assign(ns, { state: 'blocked', reason: result.reason, found: result.found, ...(result.unexplained ? { unexplained: true } : {}), provenAt: null, provenKey: null });
        if (first) { log(db, null, 'not_sent_blocked', w, { found: result.found }, result.reason); require('./economy').alertOwners(db, 'finance_btc_payout_not_sent_blocked', 'A Bitcoin "not sent" refund was stopped', 'Withdrawal ' + w.id + ' (' + usd(w.payoutCents) + '): ' + result.reason); }
        continue;
      }
      if (ns.state === 'blocked') continue;
      if (result.state === 'proven') {
        if (ns.provenKey !== result.key) { Object.assign(ns, { state: 'waiting', provenAt: at, provenKey: result.key, lastProvenAt: null, reason: result.reason + ' Checking again in 5 minutes.' }); continue; }
        if (nowMs - Date.parse(ns.provenAt) >= PROOF_GAP_MS && nowMs - Date.parse(ns.at) >= cash.notSentWaitMs()) {
          // Never refunded here: the money stays held until the owner decides (refundNotSent).
          const first = ns.state !== 'review';
          Object.assign(ns, { state: 'review', lastProvenAt: at, reason: result.reason + ' The money stays held: only the owner can return it, after checking the payout wallet\'s full history.' });
          delete ns.checkError; delete ns.checkErrorAt;
          if (first) {
            ns.reviewSince = at;
            log(db, null, 'not_sent_review', w, { coins: (ns.snapshot || []).length, evidence: ns.provenKey }, result.reason);
            require('./economy').alertOwners(db, 'finance_btc_payout_not_sent_review', 'A Bitcoin "not sent" payout needs your decision', 'Withdrawal ' + w.id + ' (' + usd(w.payoutCents) + '): ' + result.reason + ' Nothing is returned automatically. Check the payout wallet\'s full history (every address and account in Phantom). If the payout did go out, record its transaction. If nothing went out, you can return the money from Admin → Finance → Payouts to send (Bitcoin), at the earliest ' + new Date(Date.parse(ns.at) + REVIEW_MIN_MS).toISOString() + '.');
          }
          continue;
        }
        ns.reason = result.reason + ' Checking again before it goes to the owner (at the earliest ' + Math.round(cash.notSentWaitMs() / 60000) + ' minutes after the request, and after a second matching check).';
        continue;
      }
      // A failed read keeps the owner's review open but withdraws its evidence at once: nothing can
      // be returned until a new check succeeds (however recent the last successful one was).
      if (ns.state === 'review' && result.state === 'error') { Object.assign(ns, { checkError: result.reason, checkErrorAt: at, lastProvenAt: null }); continue; }
      Object.assign(ns, { state: result.state === 'unproven' ? 'needs_proof' : result.state, reason: result.reason, provenAt: null, provenKey: null, lastProvenAt: null });
    }
    const known = new Set(withdrawals(db).flatMap((y) => { const mp = y.manualPayout || {}; return [mp.txHash, mp.claim?.txHash, ...(mp.attempts || []).map((a) => a.txHash), ...(mp.rejectedClaims || []).map((r) => r.txHash)]; }).filter(Boolean));
    for (const [x, all] of watchFound) {
      const w = W(x.id); if (!w || w.manualPayout?.lateTransfer) continue;
      if (withdrawals(db).some((y) => y.id !== w.id && y.status === 'processing' && isBtc(y) && y.manualPayout.address === w.manualPayout.address)) continue;
      const found = all.filter((f) => !known.has(f.txid));
      if (!found.length) continue;
      w.manualPayout.lateTransfer = { at: new Date(nowMs).toISOString(), found };
      require('./payments').hold(db, w.userId, 'Bitcoin reached your payout address after withdrawal ' + w.id + ' was returned to you; the owner is checking it', null, 'review', 'a payment on your account needs a check');
      log(db, null, 'late_transfer_after_refund', w, { found });
      require('./economy').alertOwners(db, 'finance_btc_payout_late_transfer', 'Bitcoin went out after a "not sent" refund', 'Withdrawal ' + w.id + ' (' + usd(w.payoutCents) + ') was refunded, but Bitcoin then reached the player: ' + found.map((f) => f.txid).join(', ') + '. The player may have been paid twice. Their account is on a payment hold (no withdrawals) until you review it.');
      n++;
    }
    if (n) saveDb(db);
    return claimAnswers.filter(([, r]) => r.state === 'verified').length;
  });
}

module.exports = { QUOTE_MS, PROOF_GAP_MS, REVIEW_MIN_MS, REVIEW_FRESH_MS, WATCH_AFTER_REFUND_MS, refundSentence, issueQuote, readQuote, lockFor, start, confirm, fail, refundNotSent, verify, isBtc };
