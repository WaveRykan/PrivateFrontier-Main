'use strict';
// Sanctioned cryptocurrency addresses for automatic payouts (lib/autoPayout.js). The source is the
// US Treasury's OFAC SDN list (sdn.csv: "Digital Currency Address - XBT <address>", "... - ETH" and
// "... - USDT" for Ethereum-format addresses). The website keeps its own copy, separate from the
// payout signer's, so a payout is screened twice by two services. The list is downloaded by the
// payout job (never in a request) and kept in DATA_DIR/sanctions.json; a list that is missing or
// older than MAX_AGE_MS stops automatic payouts (they wait; manual payouts are unchanged).
// SANCTIONS_LIST_URL changes the source (tests point it at a local stand-in).
const fs = require('fs');
const path = require('path');

const MAX_AGE_MS = 48 * 3600000;
const REFRESH_MS = 12 * 3600000;
// SANCTIONS_CACHE_FILE (tests only, never in production) keeps test runs out of the data folder.
const file = () => (process.env.NODE_ENV !== 'production' && process.env.SANCTIONS_CACHE_FILE) || path.join(require('./store').DATA_DIR, 'sanctions.json');
const sourceUrl = () => String(process.env.SANCTIONS_LIST_URL || 'https://www.treasury.gov/ofac/downloads/sdn.csv').trim();
let list = null;

function parse(text) {
  const btc = new Set(), eth = new Set();
  const re = /Digital Currency Address - ([A-Z0-9]{2,10})\s+([A-Za-z0-9]{20,100})/g;
  let m, count = 0;
  while ((m = re.exec(String(text)))) {
    if (m[1] === 'XBT' || m[1] === 'BTC') { btc.add(/^(bc1|tb1|bcrt1)/i.test(m[2]) ? m[2].toLowerCase() : m[2]); count++; } else if (/^0x[0-9a-fA-F]{40}$/.test(m[2])) { eth.add(m[2].toLowerCase()); count++; }
  }
  return { btc, eth, count };
}
function load() {
  if (list) return list;
  try { const j = JSON.parse(fs.readFileSync(file(), 'utf8')); list = { btc: new Set(j.btc), eth: new Set(j.eth), fetchedAt: j.fetchedAt, count: j.count }; } catch { list = null; }
  return list;
}
async function refresh({ fetchImpl = globalThis.fetch, nowMs = Date.now(), force = false } = {}) {
  const cur = load();
  if (!force && cur && nowMs - Date.parse(cur.fetchedAt) < REFRESH_MS) return { ok: true, cached: true };
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), 30000);
  try {
    const res = await fetchImpl(sourceUrl(), { signal: ctl.signal });
    if (!res.ok) return { error: 'the sanctions list answered HTTP ' + res.status };
    const text = await res.text();
    const p = parse(text);
    if (text.length < 1000 || !p.count) return { error: 'the sanctions list download looks incomplete' };
    const out = { fetchedAt: new Date(nowMs).toISOString(), count: p.count, btc: [...p.btc], eth: [...p.eth] };
    fs.mkdirSync(path.dirname(file()), { recursive: true });
    const tmp = file() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(out)); fs.renameSync(tmp, file());
    list = { btc: p.btc, eth: p.eth, fetchedAt: out.fetchedAt, count: p.count };
    return { ok: true, count: p.count };
  } catch (e) { return { error: String(e?.name === 'AbortError' ? 'the sanctions list did not answer' : e?.message || e).replace(/https?:\/\/\S+/g, '[url]').slice(0, 160) }; } finally { clearTimeout(timer); }
}
// '' when usable, else why not.
function problem(nowMs = Date.now()) {
  const l = load();
  if (!l) return 'the sanctions list has not been downloaded yet';
  if (nowMs - Date.parse(l.fetchedAt) > MAX_AGE_MS) return 'the sanctions list is out of date (last download ' + l.fetchedAt + ')';
  return '';
}
function listed(chain, address) { const l = load(); if (!l) return false; const a = String(address || '').trim(); return chain === 'eth' ? l.eth.has(a.toLowerCase()) : l.btc.has(a) || l.btc.has(a.toLowerCase()); }
function status() { const l = load(); return l ? { fetchedAt: l.fetchedAt, count: l.count } : null; }
function resetForTests() { if (process.env.NODE_ENV !== 'production') list = null; }

module.exports = { parse, refresh, problem, listed, status, resetForTests, MAX_AGE_MS };
