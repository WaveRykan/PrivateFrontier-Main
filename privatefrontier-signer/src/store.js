'use strict';
// The signer's own records, in SIGNER_DATA_DIR (a volume of the signing service only; the website
// never sees it):
//   state.json   the payouts it signed (with the nonce or coins each one is tied to), registered
//                addresses, used approval codes and the stop switch. Written whole through a temporary
//                file, flushed to disk and renamed, BEFORE any signature leaves the service: after a
//                crash the signer finds every payout it ever signed and signs it again only with the
//                same nonce or coins (so at most one version can ever be confirmed).
//   log.jsonl    an append-only record of every decision (flushed on each line). No keys, no codes.
//   signer.lock  held while the service runs (heartbeat every 5 s); a second copy refuses to start.
// Keys are never stored here, except the throw-away test keys of SIGNER_KEY_BACKEND=local-test on a
// test network (keys.js).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const LOCK_STALE_MS = 30000;

function writeAtomic(file, text) {
  const tmp = file + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    const buf = Buffer.from(text);
    let off = 0;
    while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  if (fs.statSync(tmp).size !== Buffer.byteLength(text)) throw new Error('state file write was incomplete');
  fs.renameSync(tmp, file);
  try { const d = fs.openSync(path.dirname(file), 'r'); fs.fsyncSync(d); fs.closeSync(d); } catch {}
}

const EMPTY = () => ({ version: 1, payouts: {}, addresses: {}, paidAddresses: {}, usedCodes: [], codeFailures: [], stopped: null, nextNonce: null, anomalies: [] });

class Store {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.file = path.join(dir, 'state.json');
    this.logFile = path.join(dir, 'log.jsonl');
    this.lockFile = path.join(dir, 'signer.lock');
    this.state = this.read();
  }
  read() {
    if (!fs.existsSync(this.file)) return EMPTY();
    const raw = fs.readFileSync(this.file, 'utf8');
    let s;
    try { s = JSON.parse(raw); } catch { throw new Error('state.json is damaged; the signer will not start until it is restored (nothing is overwritten).'); }
    if (!s || s.version !== 1 || typeof s.payouts !== 'object') throw new Error('state.json is not a signer state file.');
    return { ...EMPTY(), ...s };
  }
  save() { writeAtomic(this.file, JSON.stringify(this.state)); }
  log(event, detail = {}) {
    const line = JSON.stringify({ at: new Date().toISOString(), event, ...detail }) + '\n';
    const fd = fs.openSync(this.logFile, 'a', 0o600);
    try { fs.writeSync(fd, line); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }
  // One running copy per data folder. A lock whose heartbeat stopped (a crashed copy) is taken over
  // once it is older than staleMs; a copy that is still running keeps it fresh and this one refuses.
  async lock({ staleMs = LOCK_STALE_MS, instance = crypto.randomBytes(8).toString('hex') } = {}) {
    const age = () => { try { const held = JSON.parse(fs.readFileSync(this.lockFile, 'utf8')); return Date.now() - Number(held.heartbeatAt || 0); } catch { return Infinity; } };
    const deadline = Date.now() + 2 * staleMs + 2000;
    while (fs.existsSync(this.lockFile) && age() < staleMs) {
      if (Date.now() > deadline) throw new Error('Another copy of the signer is running on this data folder. Run exactly one.');
      await new Promise((r) => setTimeout(r, 500));
    }
    this.instance = instance;
    writeAtomic(this.lockFile, JSON.stringify({ instance, pid: process.pid, heartbeatAt: Date.now() }));
    this.heartbeat = setInterval(() => { try { writeAtomic(this.lockFile, JSON.stringify({ instance, pid: process.pid, heartbeatAt: Date.now() })); } catch {} }, Math.min(5000, Math.floor(staleMs / 3)));
    this.heartbeat.unref();
  }
  unlock() { clearInterval(this.heartbeat); try { const held = JSON.parse(fs.readFileSync(this.lockFile, 'utf8')); if (held.instance === this.instance) fs.unlinkSync(this.lockFile); } catch {} }
}

module.exports = { Store, writeAtomic, LOCK_STALE_MS };
