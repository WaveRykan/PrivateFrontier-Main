// EUR → USD for Kinguin gift cards (owner decision, October 2026): the European Central Bank's
// euro foreign exchange reference rate, read from the ECB's daily file
// https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml ("1 EUR = <rate> USD").
//
// - The rate is fetched by the background job (never inside a request) and the latest valid
//   one is kept in db.kinguin.fx. The ECB publishes once per TARGET business day (around
//   16:00 CET), so on weekends and holidays the last published rate stays in use.
// - A rate older than maxAgeDays (owner setting, default 5 days, which covers a weekend plus
//   the Easter holidays) is "stale": Kinguin purchases are refused until a fresh one arrives.
// - Rates are kept as whole micro-units (1.1206 → 1120600) and every conversion is integer
//   arithmetic (BigInt), rounded up against TokenBlox, so no floating-point rounding can make
//   a sale look cheaper than it is.
const ECB_URL = 'https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml';
const DAY = 86400000;
const DEFAULT_MAX_AGE_DAYS = 5;

// Tests may point at a local file server; production always reads the ECB.
function sourceUrl() {
  const o = process.env.ECB_RATES_URL;
  return o && process.env.NODE_ENV !== 'production' ? o : ECB_URL;
}

// "1.1206" → 1120600. Only plain decimals with up to 6 places; anything else is refused.
function toMicros(text) {
  const m = /^\s*(\d{1,4})(?:\.(\d{1,6}))?\s*$/.exec(String(text ?? ''));
  if (!m) return null;
  const v = Number(m[1]) * 1e6 + Number((m[2] || '').padEnd(6, '0'));
  return Number.isSafeInteger(v) && v > 0 ? v : null;
}
const microsText = (m) => (Math.floor(m / 1e6) + '.' + String(m % 1e6).padStart(6, '0')).replace(/0+$/, '').replace(/\.$/, '');

// The ECB file: <Cube time='YYYY-MM-DD'> … <Cube currency='USD' rate='1.1206'/>.
function parseEcb(xml) {
  const text = String(xml || '');
  const date = /<Cube\s+time=['"](\d{4}-\d{2}-\d{2})['"]/.exec(text)?.[1] || null;
  const rate = /<Cube\s+currency=['"]USD['"]\s+rate=['"]([0-9.]+)['"]/.exec(text)?.[1] || null;
  const micros = toMicros(rate);
  if (!date || !micros || Number.isNaN(Date.parse(date + 'T00:00:00Z'))) return null;
  // A EUR/USD rate outside 0.5 – 3 is not a real reference rate.
  if (micros < 500000 || micros > 3000000) return null;
  return { date, rateMicros: micros };
}

function state(db) {
  if (!db.kinguin || typeof db.kinguin !== 'object') db.kinguin = {};
  return db.kinguin;
}
function current(db) { return state(db).fx || null; }
function maxAgeDays(db) {
  const v = Number(db.settings?.kinguin?.maxRateAgeDays);
  return Number.isInteger(v) && v >= 1 && v <= 10 ? v : DEFAULT_MAX_AGE_DAYS;
}
// Age in days of the rate's own date (not of when we fetched it).
function ageDays(fx, nowMs = Date.now()) { return fx ? Math.floor((nowMs - Date.parse(fx.date + 'T00:00:00Z')) / DAY) : Infinity; }
// The rate to use now, or { error } when there is none or it is too old.
function usable(db, nowMs = Date.now()) {
  const fx = current(db);
  if (!fx) return { error: 'No EUR/USD exchange rate yet. Kinguin gift cards are paused until the European Central Bank rate is loaded.' };
  if (ageDays(fx, nowMs) > maxAgeDays(db)) return { error: 'The EUR/USD exchange rate is out of date (' + fx.date + '). Kinguin gift cards are paused until a new European Central Bank rate is loaded.' };
  return { ok: true, fx };
}

// EUR cents → USD cents at a rate in micro-units, always rounded up.
function eurToUsdCents(eurCents, rateMicros) {
  const e = BigInt(Math.round(Number(eurCents))), r = BigInt(Math.round(Number(rateMicros)));
  if (e < 0n || r <= 0n) throw new Error('bad amount');
  return Number((e * r + 999999n) / 1000000n);
}
// What a supplier cost of `eurCents` really costs TokenBlox in USD cents: the converted cost
// plus the owner's fee allowance (a percentage of the cost and a fixed amount per order).
function costWithFees(eurCents, rateMicros, { feeBps = 0, feeFixedCents = 0 } = {}) {
  const usd = eurToUsdCents(eurCents, rateMicros);
  const pct = Number((BigInt(usd) * BigInt(Math.max(0, Math.round(feeBps))) + 9999n) / 10000n);
  return usd + pct + Math.max(0, Math.round(feeFixedCents));
}

// Background job: fetch the ECB file when the stored rate is missing or older than a day, at
// most once every 30 minutes. Never throws. Returns true when the stored rate changed.
async function refresh(loadDb, saveDb, { fetchImpl = globalThis.fetch, nowMs = Date.now(), force = false } = {}) {
  const security = require('./security');
  const need = await security.serialize(async () => {
    const s = state(loadDb());
    if (!force && s.fxCheckedAt && nowMs - Date.parse(s.fxCheckedAt) < 30 * 60000) return false;
    if (!force && s.fx && nowMs - Date.parse(s.fx.fetchedAt) < 12 * 3600000 && ageDays(s.fx, nowMs) < 1) return false;
    return true;
  });
  if (!need) return false;
  let parsed = null, error = null;
  try {
    const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), 15000);
    try {
      const res = await fetchImpl(sourceUrl(), { signal: ctrl.signal, headers: { Accept: 'application/xml,text/xml' } });
      const text = await res.text();
      if (res.status !== 200) error = 'The ECB answered ' + res.status + '.';
      else { parsed = parseEcb(text); if (!parsed) error = 'The ECB file could not be read.'; }
    } finally { clearTimeout(timer); }
  } catch (e) { error = 'The ECB could not be reached (' + String(e.message || e).slice(0, 80) + ').'; }
  return security.serialize(async () => {
    const db = loadDb(), s = state(db);
    s.fxCheckedAt = new Date(nowMs).toISOString();
    let changed = false;
    if (parsed) {
      // Never go back to an older rate (a cached or delayed answer).
      if (!s.fx || parsed.date >= s.fx.date) {
        changed = !s.fx || s.fx.date !== parsed.date || s.fx.rateMicros !== parsed.rateMicros;
        s.fx = { date: parsed.date, rateMicros: parsed.rateMicros, rate: microsText(parsed.rateMicros), source: 'ECB', fetchedAt: new Date(nowMs).toISOString() };
      }
      s.fxError = null;
    } else s.fxError = { at: new Date(nowMs).toISOString(), message: error };
    saveDb(db);
    return changed;
  });
}

module.exports = { ECB_URL, DEFAULT_MAX_AGE_DAYS, toMicros, microsText, parseEcb, current, usable, maxAgeDays, ageDays, eurToUsdCents, costWithFees, refresh };
