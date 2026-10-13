// Real balances behind the books (finance review, October 2026). The journal says how much settled
// money TokenBlox has (lib/economy.js position().settled); this reads what is really there, from
// sources the owner set up in the server environment, never from anything a person types:
//   plisio        Plisio's balance (lib/plisio.js heldAtPlisio), when Plisio is configured. Money
//                 still clearing at Plisio (provider:plisio:clearing) and money Plisio holds that is
//                 owed back to payers (plisio.owedCoin, when lib/plisio.js has it) are not counted.
//   usdt_wallets  USDT (ERC-20) at PAYOUT_FROM_ADDRESS plus RESERVE_USDT_ADDRESSES (optional,
//                 comma-separated watch-only addresses), when on-chain checks are set up (ETH_RPC_URL,
//                 lib/usdtCheck.js). 1 USDT = $1. Every node must answer; the lowest answer counts.
//   btc_wallets   confirmed Bitcoin at PAYOUT_BTC_FROM_ADDRESSES plus RESERVE_BTC_ADDRESSES (optional,
//                 comma-separated), when BTC_API_URL and BTC_API_URL_2 are set (lib/btcCheck.js).
//                 Both APIs must answer (the lower total counts), valued at the lower of the two
//                 price sources.
// An invalid optional address makes its source fail (shown as unverified), never skipped silently.
// Network calls happen only in check(), run by the payout job, and only for configured sources.
//
// status() decides what the reading means:
//   unverified  nothing is set up, no reading in the last 30 minutes, or a configured source
//               failed: the book figures are used and nothing read is counted;
//   verified    a complete, fresh reading covers the requirement (obligations × reserve %);
//   short       a complete, fresh reading is below it: new obligations (grants, prizes, gift
//               cards, staff budgets, cash entries) pause. Withdrawals and refunds never do.
// A reading can only lower available business funds (lib/economy.js caps settled money at it),
// never raise them above the books.
const journal = require('./journal');

const EVERY_MS = 10 * 60000, FRESH_MS = 30 * 60000, LOG_KEEP = 200;
const LABELS = { plisio: 'Plisio balance', usdt_wallets: 'USDT wallets (Ethereum)', btc_wallets: 'Bitcoin wallets' };
const list = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
const hint = (a) => String(a).slice(0, 6) + '…' + String(a).slice(-4);
const usd = (c) => '$' + (Number(c || 0) / 100).toFixed(2);

// The sources set up in the server environment (no network call).
function sources() {
  const out = [];
  if (require('./plisio').configured()) out.push('plisio');
  if (require('./usdtCheck').ready()) out.push('usdt_wallets');
  if (require('./btcCheck').configured()) out.push('btc_wallets');
  return out;
}
function usdtAddresses() {
  const eth = require('./eth'), extra = list(process.env.RESERVE_USDT_ADDRESSES);
  const bad = extra.find((a) => eth.addressProblem(a));
  if (bad) throw new Error('RESERVE_USDT_ADDRESSES has an address that is not a valid Ethereum address (' + hint(bad) + ').');
  return [...new Set([require('./usdtCheck').fromAddress(), ...extra.map((a) => a.toLowerCase())])].filter(Boolean);
}
function btcAddresses() {
  const btc = require('./btc'), extra = list(process.env.RESERVE_BTC_ADDRESSES);
  const bad = extra.find((a) => btc.addressProblem(a));
  if (bad) throw new Error('RESERVE_BTC_ADDRESSES has an address that is not a valid Bitcoin mainnet address (' + hint(bad) + ').');
  return [...new Set([...require('./btcCheck').fromAddresses(), ...extra.map(btc.normalize)])];
}
// Errors never show a URL or a key.
function scrub(err) {
  let t = String(err?.message || err || 'error').replace(/https?:\/\/\S+/g, '[url]').replace(/api_key=[^&\s]+/g, 'api_key=…');
  const key = String(process.env.PLISIO_SECRET_KEY || '');
  if (key.length >= 8) t = t.split(key).join('…');
  return t.slice(0, 200);
}

// Readers (network). Each returns what the write step needs, or throws.
const READ = {
  plisio: async ({ fetchImpl }) => {
    const held = await require('./plisio').heldAtPlisio({ fetchImpl });
    if (!held) throw new Error('Plisio\'s balance or rates could not be read.');
    return held;
  },
  usdt_wallets: async ({ fetchImpl }) => {
    const addrs = usdtAddresses(), usdtCheck = require('./usdtCheck');
    let units = 0n;
    for (const a of addrs) units += await usdtCheck.usdtBalance(a, usdtCheck.nodeUrls(), { fetchImpl });
    return { cents: Number(units / 10000n), detail: (Number(units / 10000n) / 100).toFixed(2) + ' USDT at ' + addrs.map(hint).join(', ') };
  },
  btc_wallets: async ({ fetchImpl, nowMs }) => {
    const btcCheck = require('./btcCheck'), btc = require('./btc'), addrs = btcAddresses();
    const sats = await btcCheck.confirmedSats(addrs, { fetchImpl });
    if (!btcCheck.price(nowMs)) { const p = await btcCheck.refreshPrice({ fetchImpl, nowMs }); if (p.error) throw new Error('BTC price: ' + p.error); }
    const p = btcCheck.price(nowMs);
    const low = p && Array.isArray(p.sources) && p.sources.length >= 2 ? Math.min(...p.sources.map((s) => Number(s.cents))) : NaN;
    if (!Number.isSafeInteger(low) || low <= 0) throw new Error('No usable BTC price.');
    return { cents: Number(BigInt(sats) * BigInt(low) / 100000000n), detail: btc.btcText(sats) + ' BTC (confirmed) at ' + usd(low) + '/BTC (lower price source) · ' + addrs.map(hint).join(', ') };
  }
};
// Plisio money owed back to payers (lib/plisio.js owedCoin, added with the Plisio refunds work): not
// TokenBlox's. Works whether or not that function exists; an answer that cannot be read fails the
// Plisio reading (unverified) rather than being guessed.
function plisioOwed(db, coinName) {
  const plisio = require('./plisio');
  if (typeof plisio.owedCoin !== 'function') return 0n;
  const v = plisio.owedCoin(db, coinName);
  const u = typeof v === 'bigint' ? v : plisio.units(typeof v === 'number' && Number.isFinite(v) ? v.toFixed(18) : v);
  if (u === null || u === undefined) throw new Error('The amount owed back to Plisio payers in ' + coinName + ' could not be read.');
  return u > 0n ? u : 0n;
}
function plisioReading(db, held) {
  const plisio = require('./plisio');
  let cents = 0;
  const parts = [];
  for (const c of held.coins || []) {
    const bal = plisio.units(c.balance), owed = plisioOwed(db, c.coin);
    if (bal === null || !Number.isSafeInteger(c.usdCents)) throw new Error('Plisio\'s ' + c.coin + ' balance could not be read.');
    const left = bal > owed ? bal - owed : 0n;
    cents += bal > 0n ? Number(BigInt(c.usdCents) * left / bal) : 0;
    parts.push(c.coin + ' ' + String(c.balance) + (owed > 0n ? ' (owed back to payers taken out)' : ''));
  }
  return { cents, detail: parts.join(' · ') };
}

let running = false;
async function check(loadDb, saveDb, opts = {}) {
  if (running) return null;
  running = true;
  try { return await checkOnce(loadDb, saveDb, opts); } finally { running = false; }
}
async function checkOnce(loadDb, saveDb, { nowMs = Date.now(), fetchImpl = globalThis.fetch } = {}) {
  const want = sources();
  // Sandbox test money is never in a real wallet.
  if (!want.length || require('./sandbox').on()) return null;
  const security = require('./security');
  const due = await security.serialize(async () => { const last = Date.parse(loadDb().finance?.holdings?.at || 0); return !(nowMs - last < EVERY_MS && nowMs >= last); });
  if (!due) return null;
  const raw = [];
  for (const key of want) {
    try { raw.push({ key, ok: true, value: await READ[key]({ fetchImpl, nowMs }) }); } catch (err) { raw.push({ key, ok: false, error: scrub(err) }); }
  }
  return security.serialize(async () => {
    const db = loadDb(), f = require('./financeAdmin').ensure(db), at = new Date(nowMs).toISOString();
    const out = raw.map((r) => {
      const s = { key: r.key, label: LABELS[r.key], ok: false, cents: null, at, detail: '', error: r.error || null };
      if (!r.ok) return s;
      // A Bitcoin payout in flight spends a confirmed coin and its change is unconfirmed, so the
      // wallet reads low until the next block: shown as unverified, never as a shortfall (review, Oct 2026).
      if (r.key === 'btc_wallets' && (db.finance?.withdrawals || []).some((w) => w.payoutProvider === 'manual_btc' && ['processing', 'unknown'].includes(w.status))) return { ...s, error: 'A Bitcoin payout is waiting for confirmation; the wallet is read again after it confirms.' };
      try {
        const v = r.key === 'plisio' ? plisioReading(db, r.value) : r.value;
        if (!Number.isSafeInteger(v.cents) || v.cents < 0) throw new Error('The reading is not a usable amount.');
        return { ...s, ok: true, cents: v.cents, detail: String(v.detail || '').slice(0, 300) };
      } catch (err) { return { ...s, error: scrub(err) }; }
    });
    f.holdings = { at, sources: out };
    // One compact line per reading (the last 200): each source's cents, or null when it failed.
    f.holdingsLog = [...(Array.isArray(f.holdingsLog) ? f.holdingsLog : []), { at, cents: Object.fromEntries(out.map((s) => [s.key, s.ok ? s.cents : null])) }].slice(-LOG_KEEP);
    saveDb(db);
    return f.holdings;
  });
}

// What the stored reading means for position `p` (pure; no network).
function status(db, p, nowMs = Date.now()) {
  const want = sources();
  const h = db.finance?.holdings || null;
  const base = { cents: null, at: h?.at || null, sources: Array.isArray(h?.sources) ? h.sources : [], configured: want };
  if (require('./sandbox').on()) return { ...base, state: 'unverified', reason: 'Sandbox: test money is not held in real wallets.' };
  if (!want.length) return { ...base, state: 'unverified', reason: 'No real balance can be read: Plisio, the USDT payout wallet and the Bitcoin payout wallet are not set up.' };
  const age = nowMs - Date.parse(h?.at || '');
  if (!(age <= FRESH_MS && age >= -60000)) return { ...base, state: 'unverified', reason: h ? 'The last reading (' + h.at + ') is older than 30 minutes.' : 'Not read yet.' };
  const got = base.sources.filter((s) => want.includes(s.key) && s.ok && Number.isSafeInteger(s.cents) && s.cents >= 0);
  const missing = want.filter((k) => !got.some((s) => s.key === k));
  // Payments still clearing are in Plisio's balance but are not business money yet.
  const clearing = got.some((s) => s.key === 'plisio') ? Math.max(0, journal.balance(db, 'provider:plisio:clearing')) : 0;
  const cents = Math.max(0, got.reduce((a, s) => a + s.cents, 0) - clearing);
  if (missing.length) return { ...base, state: 'unverified', reason: 'Not read: ' + missing.map((k) => LABELS[k]).join(', ') + '. The partial total is shown but not used.', cents, partial: true, clearing };
  return { ...base, state: cents >= p.required ? 'verified' : 'short', cents, clearing, shortfall: Math.max(0, p.required - cents), notWatched: Math.max(0, p.settled - cents), above: Math.max(0, cents - p.settled) };
}

module.exports = { EVERY_MS, FRESH_MS, LABELS, sources, check, status, plisioOwed };
