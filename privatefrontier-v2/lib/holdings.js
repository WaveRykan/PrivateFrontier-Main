// Real balances behind the books (finance review, October 2026). The journal says how much settled
// money TokenBlox has (lib/economy.js position().settled); this reads what is really there, from
// sources the owner set up in the server environment, never from anything a person types:
//   usdt_wallets  USDT (ERC-20) at PAYOUT_FROM_ADDRESS, the automatic payout wallet on mainnet
//                 (AUTO_PAYOUT_ETH_ADDRESS, lib/autoPayout.js), NOWPAYMENTS_USDT_ADDRESS (where NOWPayments
//                 forwards USDT payments) and RESERVE_USDT_ADDRESSES (optional, comma-separated
//                 watch-only addresses), when on-chain checks are set up (ETH_RPC_URL,
//                 lib/usdtCheck.js). 1 USDT = $1. Every node must answer; the lowest answer counts.
//   btc_wallets   confirmed Bitcoin at PAYOUT_BTC_FROM_ADDRESSES, the automatic payout wallet on
//                 mainnet (AUTO_PAYOUT_BTC_ADDRESS), NOWPAYMENTS_BTC_ADDRESS and
//                 RESERVE_BTC_ADDRESSES (optional, comma-separated), when BTC_API_URL and
//                 BTC_API_URL_2 are set (lib/btcCheck.js). Both APIs must answer (the lower total
//                 counts), valued at the lower of the two price sources.
//   sol_wallets   the Solana payout wallet(s) of NOWPayments' SOL, USDC (Solana) and USDT (Solana)
//                 (lib/nowpayments.js walletAddress), when SOL_RPC_URL (Helius) is set
//                 (lib/solCheck.js): finalized SOL valued at the lower of two SOL price sources,
//                 plus USDC and USDT of exactly their mints (lib/sol.js MINTS) at $1.
// Money in those wallets that is not TokenBlox's yet is taken out: NOWPayments payments credited
// but not settled (provider:nowpayments:clearing) and coin owed back to payers
// (lib/nowpayments.js owedCoin). Plisio was removed (October 2026): it is no longer read; money
// withdrawn from it belongs in one of these wallets.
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
const LABELS = { usdt_wallets: 'USDT wallets (Ethereum)', btc_wallets: 'Bitcoin wallets', sol_wallets: 'Solana wallets (SOL, USDC, USDT)' };
const SOL_COINS = ['SOL', 'USDC_SOL', 'USDT_SOL'];
const list = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
const hint = (a) => String(a).slice(0, 6) + '…' + String(a).slice(-4);
const usd = (c) => '$' + (Number(c || 0) / 100).toFixed(2);

// The sources set up in the server environment (no network call).
function sources() {
  const out = [];
  const has = (fn) => { try { return fn().length > 0; } catch { return true; } };
  if (require('./usdtCheck').configured() && has(usdtAddresses)) out.push('usdt_wallets');
  if (require('./btcCheck').apisReady() && require('./btcCheck').priceSources().length >= 2 && has(btcAddresses)) out.push('btc_wallets');
  if (require('./solCheck').configured() && has(solAddresses)) out.push('sol_wallets');
  return out;
}
function usdtAddresses() {
  const eth = require('./eth'), extra = list(process.env.RESERVE_USDT_ADDRESSES);
  const bad = extra.find((a) => eth.addressProblem(a));
  if (bad) throw new Error('RESERVE_USDT_ADDRESSES has an address that is not a valid Ethereum address (' + hint(bad) + ').');
  if (String(process.env.NOWPAYMENTS_USDT_ADDRESS || '').trim() && !require('./nowpayments').walletAddress('USDT')) throw new Error('NOWPAYMENTS_USDT_ADDRESS is not a valid Ethereum address.');
  return [...new Set([require('./usdtCheck').fromAddress(), require('./autoPayout').mainnetWallets().eth, require('./nowpayments').walletAddress('USDT'), ...extra.map((a) => a.toLowerCase())])].filter(Boolean);
}
function btcAddresses() {
  const btc = require('./btc'), extra = list(process.env.RESERVE_BTC_ADDRESSES);
  const bad = extra.find((a) => btc.addressProblem(a));
  if (bad) throw new Error('RESERVE_BTC_ADDRESSES has an address that is not a valid Bitcoin mainnet address (' + hint(bad) + ').');
  if (String(process.env.NOWPAYMENTS_BTC_ADDRESS || '').trim() && !require('./nowpayments').walletAddress('BTC')) throw new Error('NOWPAYMENTS_BTC_ADDRESS is not a valid Bitcoin mainnet address.');
  return [...new Set([...require('./btcCheck').fromAddresses(), require('./autoPayout').mainnetWallets().btc, require('./nowpayments').walletAddress('BTC'), ...extra.map(btc.normalize)])].filter(Boolean);
}
// The Solana payout wallets, with the coins each one receives.
function solAddresses() {
  const np = require('./nowpayments'), out = new Map();
  for (const id of SOL_COINS) {
    const src = np.walletSource(id);
    if (src && !np.walletAddress(id)) throw new Error(src.name + ' is not a valid Solana wallet address.');
    const a = np.walletAddress(id);
    if (a) out.set(a, [...(out.get(a) || []), id]);
  }
  return [...out.entries()].map(([address, coins]) => ({ address, coins }));
}
// Errors never show a URL or a key.
function scrub(err) {
  let t = String(err?.message || err || 'error').replace(/https?:\/\/\S+/g, '[url]').replace(/api_key=[^&\s]+/g, 'api_key=…');
  const key = String(process.env.NOWPAYMENTS_API_KEY || '');
  if (key.length >= 8) t = t.split(key).join('…');
  return t.slice(0, 200);
}

// Readers (network). Each returns what the write step needs, or throws.
const READ = {
  usdt_wallets: async ({ fetchImpl }) => {
    const addrs = usdtAddresses(), usdtCheck = require('./usdtCheck');
    let units = 0n;
    for (const a of addrs) units += await usdtCheck.usdtBalance(a, usdtCheck.nodeUrls(), { fetchImpl });
    return { cents: Number(units / 10000n), units: units * 10n ** 12n, detail: (Number(units / 10000n) / 100).toFixed(2) + ' USDT at ' + addrs.map(hint).join(', ') };
  },
  btc_wallets: async ({ fetchImpl, nowMs }) => {
    const btcCheck = require('./btcCheck'), btc = require('./btc'), addrs = btcAddresses();
    const sats = await btcCheck.confirmedSats(addrs, { fetchImpl });
    if (!btcCheck.price(nowMs)) { const p = await btcCheck.refreshPrice({ fetchImpl, nowMs }); if (p.error) throw new Error('BTC price: ' + p.error); }
    const p = btcCheck.price(nowMs);
    const low = p && Array.isArray(p.sources) && p.sources.length >= 2 ? Math.min(...p.sources.map((s) => Number(s.cents))) : NaN;
    if (!Number.isSafeInteger(low) || low <= 0) throw new Error('No usable BTC price.');
    return { cents: Number(BigInt(sats) * BigInt(low) / 100000000n), units: BigInt(sats) * 10n ** 10n, detail: btc.btcText(sats) + ' BTC (confirmed) at ' + usd(low) + '/BTC (lower price source) · ' + addrs.map(hint).join(', ') };
  },
  // Each coin counts only at a wallet that receives it (so the same coin is never counted twice).
  sol_wallets: async ({ fetchImpl }) => {
    const solCheck = require('./solCheck'), { MINTS } = require('./sol'), np = require('./nowpayments');
    const wallets = solAddresses();
    const priceCents = wallets.some((w) => w.coins.includes('SOL')) ? await solCheck.lowerPriceCents({ fetchImpl }) : 0;
    const total = { SOL: 0n, USDC_SOL: 0n, USDT_SOL: 0n };
    for (const w of wallets) {
      const b = await solCheck.balances(w.address, w.coins.filter((c) => MINTS[c]).map((c) => MINTS[c]), { fetchImpl });
      if (w.coins.includes('SOL')) total.SOL += b.lamports;
      for (const c of ['USDC_SOL', 'USDT_SOL']) if (w.coins.includes(c)) total[c] += b.tokens[MINTS[c]];
    }
    // Cents of each coin (rounded down) and its amount in 18-decimal units, for owed-back amounts.
    const parts = [
      { coin: 'SOL', cents: Number(total.SOL * BigInt(priceCents) / 1000000000n), units: total.SOL * 10n ** 9n },
      { coin: 'USDC_SOL', cents: Number(total.USDC_SOL / 10000n), units: total.USDC_SOL * 10n ** 12n },
      { coin: 'USDT_SOL', cents: Number(total.USDT_SOL / 10000n), units: total.USDT_SOL * 10n ** 12n }
    ];
    const text = (u) => np.unitsText(u);
    return { cents: parts.reduce((a, x) => a + x.cents, 0), parts, detail: text(parts[0].units) + ' SOL' + (priceCents ? ' at ' + usd(priceCents) + '/SOL (lower price source)' : '') + ', ' + text(parts[1].units) + ' USDC, ' + text(parts[2].units) + ' USDT (finalized) · ' + wallets.map((w) => hint(w.address)).join(', ') };
  }
};
// Coin owed back to NOWPayments payers sits in the payout wallets but is not TokenBlox's money.
function owedCents(db, coinName, cents, units) {
  const owed = require('./nowpayments').owedCoin(db, coinName);
  if (owed <= 0n || units <= 0n) return 0;
  return Number((BigInt(cents) * (owed < units ? owed : units) + units - 1n) / units);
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
        const v = r.value;
        if (!Number.isSafeInteger(v.cents) || v.cents < 0) throw new Error('The reading is not a usable amount.');
        const owed = Array.isArray(v.parts) ? v.parts.reduce((a, x) => a + owedCents(db, x.coin, x.cents, x.units), 0) : owedCents(db, r.key === 'usdt_wallets' ? 'USDT' : 'BTC', v.cents, v.units ?? 0n);
        return { ...s, ok: true, cents: Math.max(0, v.cents - owed), detail: String(v.detail || '').slice(0, 260) + (owed ? ' (owed back to payers taken out)' : '') };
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
  if (!want.length) return { ...base, state: 'unverified', reason: 'No real balance can be read: the USDT, Bitcoin and Solana wallets are not set up for on-chain checks.' };
  const age = nowMs - Date.parse(h?.at || '');
  if (!(age <= FRESH_MS && age >= -60000)) return { ...base, state: 'unverified', reason: h ? 'The last reading (' + h.at + ') is older than 30 minutes.' : 'Not read yet.' };
  const got = base.sources.filter((s) => want.includes(s.key) && s.ok && Number.isSafeInteger(s.cents) && s.cents >= 0);
  const missing = want.filter((k) => !got.some((s) => s.key === k));
  // NOWPayments payments credited but not settled are already in the payout wallets but are not
  // business money yet.
  const clearing = got.length ? Math.max(0, journal.balance(db, 'provider:nowpayments:clearing')) : 0;
  const cents = Math.max(0, got.reduce((a, s) => a + s.cents, 0) - clearing);
  if (missing.length) return { ...base, state: 'unverified', reason: 'Not read: ' + missing.map((k) => LABELS[k]).join(', ') + '. The partial total is shown but not used.', cents, partial: true, clearing };
  return { ...base, state: cents >= p.required ? 'verified' : 'short', cents, clearing, shortfall: Math.max(0, p.required - cents), notWatched: Math.max(0, p.settled - cents), above: Math.max(0, cents - p.settled) };
}

module.exports = { EVERY_MS, FRESH_MS, LABELS, sources, check, status };
