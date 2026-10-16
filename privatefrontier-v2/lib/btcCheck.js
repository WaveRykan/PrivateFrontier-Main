// Proof of a manual BTC payout, read from Bitcoin itself (lib/btcPayout.js), and the BTC price.
//
// Switched off until the owner sets, in the server environment (never in code or GitHub):
//   PAYOUTS_MANUAL_BTC        "1" offers Bitcoin as a payout method
//   BTC_API_URL, BTC_API_URL_2 two Esplora-compatible Bitcoin mainnet APIs from different
//                             providers (https), for example https://mempool.space/api and
//                             https://blockstream.info/api. Both are required and every check must
//                             come out the same on both; a source that is down holds everything.
//   PAYOUT_BTC_FROM_ADDRESSES the payout wallet's Bitcoin address (Phantom shows one; a second one,
//                             comma-separated, if the wallet uses both a SegWit and a Taproot one)
// Optional: BTC_MIN_CONFIRMATIONS (default and minimum 3), BTC_PRICE_SOURCES (default
// "coinbase,kraken"; also "bitstamp", "mempool"; at least two), BTC_PRICE_MAX_SPREAD_PCT (default 1:
// the sources must agree within this), BTC_RATE_LOCK_HOURS (default 24: how long the BTC amount the
// player confirmed is honoured).
//
// A transaction id alone proves nothing. The payout job marks a BTC payout paid only when both APIs
// return the same transaction and it:
//   - spends only coins of the payout wallet (every input's address is in PAYOUT_BTC_FROM_ADDRESSES),
//   - pays the player's saved address exactly the satoshis prepared for this payout,
//   - pays nothing else except change back to the payout wallet,
//   - was mined in a block not older than the withdrawal request (2 hours of block-time tolerance),
//   - has at least BTC_MIN_CONFIRMATIONS confirmations in the same block on both APIs.
// A transaction that is not found, not confirmed or only seen by one API stays pending: it is never
// treated as unsent. Network calls happen only in the payout job, never in a request.
const btc = require('./btc');

const on = (v) => /^(1|true|yes)$/i.test(String(v || '').trim());
const urlOk = (u) => /^https:\/\/[^\s]+$/i.test(u) || (process.env.NODE_ENV !== 'production' && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//i.test(u + '/'));
const clean = (u) => String(u || '').trim().replace(/\/+$/, '');
function apiUrls() { return [clean(process.env.BTC_API_URL), clean(process.env.BTC_API_URL_2)]; }
function fromAddresses() {
  const list = String(process.env.PAYOUT_BTC_FROM_ADDRESSES || '').split(',').map((s) => s.trim()).filter(Boolean);
  return list.length >= 1 && list.length <= 3 && list.every((a) => !btc.addressProblem(a)) ? list.map(btc.normalize) : [];
}
const MIN_CONFIRMATIONS = 3;
function minConfirmations() {
  const n = Number(process.env.BTC_MIN_CONFIRMATIONS);
  return Number.isInteger(n) && n >= MIN_CONFIRMATIONS && n <= 100 ? n : MIN_CONFIRMATIONS;
}
// ---------------- the BTC price ----------------
// Public tickers, fixed here (never a typed address). Each returns USD per BTC.
const PRICE_SOURCES = {
  coinbase: { url: 'https://api.coinbase.com/v2/prices/BTC-USD/spot', read: (j) => j?.data?.currency === 'USD' && j.data.amount },
  kraken: { url: 'https://api.kraken.com/0/public/Ticker?pair=XBTUSD', read: (j) => !(j?.error || []).length && Object.values(j?.result || {})[0]?.c?.[0] },
  bitstamp: { url: 'https://www.bitstamp.net/api/v2/ticker/btcusd/', read: (j) => j?.last },
  mempool: { url: 'https://mempool.space/api/v1/prices', read: (j) => j?.USD }
};
function priceSources() {
  const names = String(process.env.BTC_PRICE_SOURCES || 'coinbase,kraken').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
  const uniq = [...new Set(names)];
  return uniq.length >= 2 && uniq.every((n) => PRICE_SOURCES[n]) ? uniq : [];
}
// Tests point the tickers at a local stand-in; never in production.
function sourceUrl(name) {
  const base = process.env.NODE_ENV !== 'production' ? clean(process.env.BTC_PRICE_TEST_BASE) : '';
  return base ? base + '/' + name : PRICE_SOURCES[name].url;
}
function maxSpreadBps() {
  const v = Number(process.env.BTC_PRICE_MAX_SPREAD_PCT);
  return Number.isFinite(v) && v >= 0.1 && v <= 3 ? Math.round(v * 100) : 100;
}
function rateLockMs() {
  const v = Number(process.env.BTC_RATE_LOCK_HOURS);
  return (Number.isFinite(v) && v >= 1 && v <= 72 ? v : 24) * 3600000;
}
// Configured: both APIs (valid, different), the payout wallet and two price sources.
function configured() {
  const [a, b] = apiUrls();
  return urlOk(a) && urlOk(b) && a !== b && fromAddresses().length > 0 && priceSources().length >= 2;
}
function enabled() { return on(process.env.PAYOUTS_MANUAL_BTC) && configured(); }
// Both Bitcoin APIs are set (valid and different): enough to read transactions and balances
// (lib/nowpayments.js settlement proof, lib/holdings.js), without the payout wallet.
function apisReady() { const [a, b] = apiUrls(); return urlOk(a) && urlOk(b) && a !== b; }
function setupProblem() {
  const [a, b] = apiUrls();
  if (!urlOk(a)) return 'BTC_API_URL is not set to an https Bitcoin mainnet API (Esplora, for example https://mempool.space/api).';
  if (!urlOk(b)) return 'BTC_API_URL_2 is not set to a second https Bitcoin mainnet API from another provider (for example https://blockstream.info/api).';
  if (a === b) return 'BTC_API_URL_2 is the same API as BTC_API_URL. Use a second provider.';
  if (!fromAddresses().length) return 'PAYOUT_BTC_FROM_ADDRESSES is not set to the payout wallet\'s Bitcoin mainnet address (one to three, comma-separated).';
  if (!priceSources().length) return 'BTC_PRICE_SOURCES must name at least two known price sources (coinbase, kraken, bitstamp, mempool).';
  return '';
}

// The latest price: kept in memory only (refreshed by the payout job), used while fresh.
const PRICE_FRESH_MS = 3 * 60000;
let lastPrice = null;
async function refreshPrice({ fetchImpl = globalThis.fetch, nowMs = Date.now() } = {}) {
  const names = priceSources();
  if (names.length < 2) return { error: 'not configured' };
  const got = [];
  for (const name of names) {
    try {
      const r = await getJson(sourceUrl(name), '', { fetchImpl, what: 'the ' + name + ' price' });
      const v = Number(PRICE_SOURCES[name].read(r));
      if (!(v > 1000 && v < 100000000)) return { error: name + ' gave no usable BTC price' };
      got.push({ name, cents: Math.round(v * 100) });
    } catch (err) { return { error: name + ': ' + err.message }; }
  }
  const lo = Math.min(...got.map((g) => g.cents)), hi = Math.max(...got.map((g) => g.cents));
  if ((hi - lo) * 10000 > lo * maxSpreadBps()) return { error: 'the price sources disagree by more than ' + (maxSpreadBps() / 100) + '%: ' + got.map((g) => g.name + ' $' + (g.cents / 100).toFixed(2)).join(', ') };
  lastPrice = { usdPerBtcCents: Math.round(got.reduce((s, g) => s + g.cents, 0) / got.length), sources: got, at: nowMs };
  return { ok: true, price: lastPrice };
}
function price(nowMs = Date.now()) { return lastPrice && nowMs - lastPrice.at <= PRICE_FRESH_MS && nowMs >= lastPrice.at - 60000 ? lastPrice : null; }
function setPriceForTests(p) { if (process.env.NODE_ENV === 'production') return; lastPrice = p; }

// ---------------- Esplora ----------------
async function getJson(base, pathname, { fetchImpl = globalThis.fetch, what = 'the Bitcoin API', text = false, allow404 = false } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 10000);
  try {
    const res = await fetchImpl(base + pathname, { method: 'GET', signal: ctl.signal, headers: { Accept: text ? 'text/plain' : 'application/json' } });
    if (allow404 && res.status === 404) return null;
    if (!res.ok) throw new Error(what + ' answered HTTP ' + res.status);
    if (text) return (await res.text()).trim();
    return await res.json();
  } catch (err) {
    throw new Error(err.name === 'AbortError' ? what + ' did not answer within 10 seconds' : String(err.message || err).replace(/https?:\/\/\S+/g, '[api]'));
  } finally { clearTimeout(timer); }
}
// opts.minTip: the lowest believable block height (mainnet 800000; only automatic payouts on a
// test network pass that network's).
const api = (url, opts = {}) => ({
  tip: async () => { const t = await getJson(url, '/blocks/tip/height', { ...opts, text: true }); const n = Number(t); if (!Number.isInteger(n) || n < (opts.minTip ?? 800000)) throw new Error('the Bitcoin API gave no usable block height'); return n; },
  tx: (txid) => getJson(url, '/tx/' + txid, { ...opts, allow404: true }),
  outspend: (txid, vout) => getJson(url, '/tx/' + txid + '/outspend/' + vout, opts),
  utxos: (address) => getJson(url, '/address/' + address + '/utxo', opts),
  // An address's transactions, newest first (unconfirmed ones first), back to sinceMs. Refuses to
  // guess when the history is longer than it reads.
  history: async (address, sinceMs, maxPages = 20) => {
    const out = [];
    let page = await getJson(url, '/address/' + address + '/txs', opts);
    for (let i = 0; i < maxPages; i++) {
      if (!Array.isArray(page)) throw new Error('the Bitcoin API gave no transaction list');
      out.push(...page);
      const chain = page.filter((t) => t.status?.confirmed);
      const oldest = chain[chain.length - 1];
      if (!oldest || chain.length < 25 || oldest.status.block_time * 1000 < sinceMs - 2 * 3600000) return out;
      page = await getJson(url, '/address/' + address + '/txs/chain/' + oldest.txid, opts);
    }
    throw new Error('the payout wallet has too many transactions to read back to the request');
  }
});
const TXID = /^[0-9a-f]{64}$/;
// Confirmed satoshis at `addresses`: for the check of real balances against the books
// (lib/holdings.js, finance review, October 2026). Both APIs must answer and the lower total
// counts; coins not confirmed yet never count.
async function confirmedSats(addresses, { fetchImpl = globalThis.fetch } = {}) {
  const urls = apiUrls();
  if (!urls.every(urlOk) || urls[0] === urls[1]) throw new Error('BTC_API_URL and BTC_API_URL_2 are not set up.');
  const totals = [];
  for (const url of urls) {
    let sum = 0;
    for (const a of addresses) {
      const list = await api(url, { fetchImpl }).utxos(a);
      if (!Array.isArray(list)) throw new Error('the Bitcoin API gave no coin list');
      for (const u of list) {
        if (!u?.status?.confirmed) continue;
        if (!Number.isSafeInteger(u.value) || u.value < 0) throw new Error('the Bitcoin API gave an unreadable amount');
        sum += u.value;
      }
    }
    totals.push(sum);
  }
  return Math.min(...totals);
}


// ---------------- checks (pure: the job gathers the answers, these decide) ----------------
const outpoint = (v) => v.txid + ':' + v.vout;
// What both APIs agree a transaction is; null when they differ.
function sameTx(a, b) {
  if (!a || !b || a.txid !== b.txid) return false;
  const shape = (t) => JSON.stringify([t.vin.map((v) => [outpoint(v), v.prevout?.scriptpubkey_address || null, v.prevout?.value]), t.vout.map((o) => [o.scriptpubkey_address || o.scriptpubkey_type, o.value]), t.fee]);
  return shape(a) === shape(b);
}
// One payout claim: txs and tips are what each API returned. Returns { state: verified | pending |
// rejected, reason, detail }.
function checkClaim({ txs, tips, address, sats, fromAddrs, notBeforeMs, minConf }) {
  const to = btc.normalize(address), from = new Set(fromAddrs.map(btc.normalize));
  if (txs.every((t) => !t)) return { state: 'pending', reason: 'The transaction is not found on Bitcoin yet (by either API). It is never treated as unsent; record a different transaction or "Not sent" if this one was not broadcast.' };
  if (txs.some((t) => !t)) return { state: 'pending', reason: 'Only one of the two Bitcoin APIs knows this transaction so far.' };
  if (!sameTx(txs[0], txs[1])) return { state: 'pending', reason: 'The two Bitcoin APIs report different contents for this transaction; waiting until they agree.' };
  const tx = txs[0];
  const toPlayer = tx.vout.filter((o) => btc.normalize(o.scriptpubkey_address || '') === to).reduce((s, o) => s + Number(o.value), 0);
  // Kept for every transaction both APIs agree on, rejected or not: its coins and whether it pays
  // the player are what a later "Not sent" has to rule out (a rejected transaction can still be mined).
  const detail = { txid: tx.txid, fee: Number(tx.fee), inputs: tx.vin.map(outpoint), toPlayerSats: toPlayer };
  const foreign = tx.vin.filter((v) => !from.has(btc.normalize(v.prevout?.scriptpubkey_address || '')));
  if (foreign.length) return { state: 'rejected', reason: 'The transaction spends coins that are not from the payout wallet (PAYOUT_BTC_FROM_ADDRESSES). If Phantom also uses another Bitcoin address (SegWit and Taproot each have one), add it there.', detail };
  if (toPlayer !== Number(sats)) return { state: 'rejected', reason: 'The transaction pays the player\'s address ' + btc.btcText(toPlayer) + ' BTC, not exactly ' + btc.btcText(sats) + ' BTC.', detail };
  const other = tx.vout.filter((o) => { const a = btc.normalize(o.scriptpubkey_address || ''); return a !== to && !from.has(a) && !(o.scriptpubkey_type === 'op_return' && !Number(o.value)); });
  if (other.length) return { state: 'rejected', reason: 'The transaction also pays an address that is neither the player nor the payout wallet. Send each payout on its own.', detail };
  const rbf = tx.vin.some((v) => Number(v.sequence) < 0xfffffffe);
  if (!tx.status?.confirmed || !txs[1].status?.confirmed) return { state: 'pending', reason: 'In the mempool, not mined yet (0 confirmations)' + (rbf ? '; it can still be replaced (RBF)' : '') + '.', detail };
  if (tx.status.block_hash !== txs[1].status.block_hash) return { state: 'pending', reason: 'The two Bitcoin APIs see it in different blocks; waiting until they agree.', detail };
  if (tx.status.block_time * 1000 < notBeforeMs - 2 * 3600000) return { state: 'rejected', reason: 'The transaction was mined before this withdrawal was requested: it belongs to something else.' };
  const conf = Math.min(...tips.map((h) => h - tx.status.block_height + 1));
  if (conf < minConf) return { state: 'pending', reason: conf + ' of ' + minConf + ' confirmations.', detail: { ...detail, confirmations: conf } };
  return { state: 'verified', reason: 'Paid: ' + btc.btcText(sats) + ' BTC to the player, ' + conf + ' confirmations on both APIs.', detail: { ...detail, confirmations: conf, blockHash: tx.status.block_hash, blockHeight: tx.status.block_height } };
}
// Transactions of the payout wallet that pay `address` (any amount), with what both APIs agree on.
// Unconfirmed ones count too: a transfer seen anywhere stops a "not sent" refund.
function transfersTo(histories, address, fromAddrs, sinceMs) {
  const to = btc.normalize(address), from = new Set(fromAddrs.map(btc.normalize)), seen = new Map();
  for (const list of histories) for (const t of list) {
    if (t.status?.confirmed && t.status.block_time * 1000 < sinceMs - 2 * 3600000) continue;
    if (!t.vin.some((v) => from.has(btc.normalize(v.prevout?.scriptpubkey_address || '')))) continue;
    const paid = t.vout.filter((o) => btc.normalize(o.scriptpubkey_address || '') === to).reduce((s, o) => s + Number(o.value), 0);
    if (paid > 0 && !seen.has(t.txid)) seen.set(t.txid, { txid: t.txid, sats: paid, confirmed: Boolean(t.status?.confirmed) });
  }
  return [...seen.values()];
}

// Payout wallet transactions since the request that sent Bitcoin somewhere unexplained: not back to
// the payout wallet, not to this player, and not a payout recorded for any withdrawal. Change that
// went to an address the payout wallet list does not have, or a payment nobody recorded, is such a
// transaction; coins there are out of sight, so a "not sent" refund is never proven while one exists.
function unexplained(histories, fromAddrs, playerAddress, knownTxids, sinceMs) {
  const to = btc.normalize(playerAddress), from = new Set(fromAddrs.map(btc.normalize)), known = new Set(knownTxids), seen = new Map();
  for (const list of histories) for (const t of list) {
    if (t.status?.confirmed && t.status.block_time * 1000 < sinceMs - 2 * 3600000) continue;
    if (known.has(t.txid) || seen.has(t.txid)) continue;
    if (!t.vin.some((v) => from.has(btc.normalize(v.prevout?.scriptpubkey_address || '')))) continue;
    const out = t.vout.filter((o) => { const a = btc.normalize(o.scriptpubkey_address || ''); return a !== to && !from.has(a) && !(o.scriptpubkey_type === 'op_return' && !Number(o.value)); });
    if (out.length) seen.set(t.txid, { txid: t.txid, to: out.map((o) => o.scriptpubkey_address || o.scriptpubkey_type).slice(0, 3), sats: out.reduce((s, o) => s + Number(o.value), 0), confirmed: Boolean(t.status?.confirmed) });
  }
  return [...seen.values()];
}
// Any transaction since the request, from anyone, paying the player's address exactly one of the
// amounts this payout could have sent: the payout may have gone out from an address the payout
// wallet list does not have.
function exactAmountTo(histories, playerAddress, satsList, sinceMs) {
  const to = btc.normalize(playerAddress), want = new Set(satsList.filter((x) => Number.isSafeInteger(x) && x > 0)), seen = new Map();
  for (const list of histories) for (const t of list) {
    if (t.status?.confirmed && t.status.block_time * 1000 < sinceMs - 2 * 3600000) continue;
    const paid = t.vout.filter((o) => btc.normalize(o.scriptpubkey_address || '') === to).reduce((s, o) => s + Number(o.value), 0);
    if (want.has(paid) && !seen.has(t.txid)) seen.set(t.txid, { txid: t.txid, sats: paid, confirmed: Boolean(t.status?.confirmed) });
  }
  return [...seen.values()];
}

module.exports = { apisReady, confirmedSats, unexplained, exactAmountTo, configured, enabled, setupProblem, apiUrls, fromAddresses, minConfirmations, MIN_CONFIRMATIONS, priceSources, PRICE_SOURCES, sourceUrl, maxSpreadBps, rateLockMs, refreshPrice, price, setPriceForTests, PRICE_FRESH_MS, api, TXID, checkClaim, transfersTo, sameTx, outpoint };
