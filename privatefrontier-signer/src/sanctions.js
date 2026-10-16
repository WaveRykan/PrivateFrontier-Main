'use strict';
// Sanctioned cryptocurrency addresses. The source is the US Treasury's OFAC SDN list (sdn.csv),
// whose remarks name addresses as "Digital Currency Address - XBT <address>" (Bitcoin) and
// "... - ETH <address>" / "... - USDT <address>" (Ethereum-format ones are kept). The signer
// downloads it itself (SIGNER_SANCTIONS_URL) and keeps the last good copy in its data folder. A list
// that is missing or older than SIGNER_SANCTIONS_MAX_AGE_HOURS stops every payout (fail closed).
const fs = require('fs');
const path = require('path');
const { fetchWithTimeout } = require('./chain');
const { writeAtomic } = require('./store');

function parse(text) {
  const btc = new Set(), eth = new Set();
  const re = /Digital Currency Address - ([A-Z0-9]{2,10})\s+([A-Za-z0-9]{20,100})/g;
  let m, count = 0;
  while ((m = re.exec(String(text)))) {
    const kind = m[1], a = m[2];
    if (kind === 'XBT' || kind === 'BTC') { btc.add(/^(bc1|tb1|bcrt1)/i.test(a) ? a.toLowerCase() : a); count++; } else if (/^0x[0-9a-fA-F]{40}$/.test(a)) { eth.add(a.toLowerCase()); count++; }
  }
  return { btc, eth, count };
}

class SanctionsList {
  constructor(cfg) { this.cfg = cfg; this.file = path.join(cfg.dataDir, 'sanctions.json'); this.list = null; this.load(); }
  load() {
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.list = { btc: new Set(j.btc), eth: new Set(j.eth), fetchedAt: j.fetchedAt, count: j.count };
    } catch { this.list = null; }
  }
  async refresh(nowMs = Date.now()) {
    const res = await fetchWithTimeout(this.cfg.sanctions.url, {}, 30000);
    if (!res.ok) throw new Error('the sanctions list answered HTTP ' + res.status);
    const text = await res.text();
    // The real list is several MB and always names addresses; a tiny or empty answer is not trusted.
    const p = parse(text);
    if (text.length < 1000 || !p.count) throw new Error('the sanctions list download looks incomplete');
    writeAtomic(this.file, JSON.stringify({ fetchedAt: new Date(nowMs).toISOString(), count: p.count, btc: [...p.btc], eth: [...p.eth] }));
    this.load();
    return p.count;
  }
  // '' when the list is usable, else why not.
  problem(nowMs = Date.now()) {
    if (!this.list) return 'the sanctions list has not been downloaded yet';
    if (nowMs - Date.parse(this.list.fetchedAt) > this.cfg.sanctions.maxAgeMs) return 'the sanctions list is out of date (last download ' + this.list.fetchedAt + ')';
    return '';
  }
  listed(chain, address) { const a = String(address).trim(); return chain === 'eth' ? this.list.eth.has(a.toLowerCase()) : this.list.btc.has(a) || this.list.btc.has(a.toLowerCase()); }
}

module.exports = { parse, SanctionsList };
