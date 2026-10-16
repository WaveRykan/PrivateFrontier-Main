// Security layer (Piece 11). Everything here runs inside the website process; the edge
// protection that has to live in front of it (DDoS absorption, managed WAF rules) is described
// on Admin -> Security and in README.md.
//
// - Client IP: proxy headers are only trusted from a trusted proxy (loopback/private network
//   or TRUST_PROXY=1), so nobody can fake their IP to dodge limits or bans.
// - Request filter ("WAF"): drops exploit probes and scanner traffic before any route runs.
// - Budgets: per-IP request and connection limits; repeat offenders are blocked for a while.
// - CSRF: state-changing requests from another site are refused (Origin/Referer check), on
//   top of SameSite=Lax cookies.
// - One at a time: every state-changing request reads its whole body first (size and time
//   limited) and then runs alone, so two requests can never interleave a balance check and a
//   ledger write (no double spends, double joins or duplicated payouts).
// - Ledger seal: every Token transaction is chained with an HMAC whose key lives outside
//   db.json, so editing balances by hand is detected.
// - Integrity checker, security events with owner alerts, and automatic backups.
const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

// ---------- Client IP ----------
// Who the visitor really is. Headers that name a visitor are only believed from traffic we
// can trust, so nobody can fake an address to dodge limits, bans or the same-connection check.
//
// TRUST_PROXY:
//   unset / "auto"  a proxy on this machine, a private network or Railway's internal network
//                   (100.64.0.0/10) may name the visitor: Railway's X-Real-IP when the
//                   connection comes from Railway's network, otherwise the right-most
//                   X-Forwarded-For address (the one our own proxy added),
//   "railway"       the same, for Railway explicitly,
//   "cloudflare"    Cloudflare in front of Railway: CF-Connecting-IP is believed ONLY on
//                   requests that carry our Cloudflare edge secret (CF_EDGE_SECRET, added by a
//                   Cloudflare Transform Rule). Once the secret is set, a request without it
//                   (someone calling the Railway address directly, or the bot over Railway's
//                   private network) gets NO visitor address from headers at all: it counts
//                   as the internal hop that delivered it, which is never blocked, banned or
//                   compared. So no header a direct caller sends can matter, whatever Railway
//                   does with X-Real-IP. (Without the secret, Railway's X-Real-IP is used.)
//   "0" / "false"   never (the app is directly on the internet),
//   "1".."5"        always, counting that many proxies from the right of X-Forwarded-For.
const net = require('net');
function normalizeIp(value) {
  const ip = String(value || '').trim().slice(0, 64);
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip;
}
// Railway (and most carrier-grade NAT) uses 100.64.0.0/10 for its internal hops.
function isSharedAddress(ip) {
  return /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(String(ip || ''));
}
// Addresses that never name a visitor: loopback, private, link-local and Railway's internal
// network. They are never blocked, never stored as a player's address and never compared.
function isPrivateAddress(ip) {
  return ip === '127.0.0.1' || ip === '::1' || /^10\./.test(ip) || /^192\.168\./.test(ip) || /^172\.(1[6-9]|2\d|3[01])\./.test(ip)
    || /^169\.254\./.test(ip) || /^f[cd][0-9a-f]{2}:/i.test(ip) || /^fe80:/i.test(ip) || isSharedAddress(ip);
}
function proxySetting() { return String(process.env.TRUST_PROXY || 'auto').toLowerCase(); }
function trustProxy(remote) {
  const setting = proxySetting();
  if (setting === '0' || setting === 'false' || setting === 'no') return false;
  if (setting === 'auto' || setting === '' || setting === 'railway' || setting === 'cloudflare') return isPrivateAddress(remote);
  return true;
}
// The Cloudflare edge secret: a Transform Rule in Cloudflare adds the header
// X-TokenBlox-Edge: <CF_EDGE_SECRET> to every request it forwards. Only Cloudflare (our zone)
// knows it, so a request carrying it really came through our Cloudflare.
const EDGE_HEADER = 'x-tokenblox-edge';
function edgeSecret() {
  const s = String(process.env.CF_EDGE_SECRET || '');
  return s.length >= 24 ? s : '';
}
function edgeVerified(req) {
  const secret = edgeSecret();
  const sent = req.headers?.[EDGE_HEADER];
  if (!secret || typeof sent !== 'string' || !sent) return false;
  const a = crypto.createHash('sha256').update(sent).digest(), b = crypto.createHash('sha256').update(secret).digest();
  return crypto.timingSafeEqual(a, b);
}
// Cloudflare-only mode (CF_EDGE_REQUIRED=1): refuse requests that did not come through our
// Cloudflare, so the Railway address cannot be used to go around Cloudflare at all.
function edgeRequired() {
  return proxySetting() === 'cloudflare' && Boolean(edgeSecret()) && /^(1|true|yes)$/i.test(String(process.env.CF_EDGE_REQUIRED || ''));
}
function validPublic(ip) {
  const v = normalizeIp(ip);
  return net.isIP(v) && !isPrivateAddress(v) ? v : '';
}
function clientIp(req) {
  const remote = normalizeIp(req.socket?.remoteAddress || '');
  const setting = proxySetting();
  if (setting === 'cloudflare' && edgeSecret()) {
    if (!isPrivateAddress(remote) || !edgeVerified(req)) return remote;
    return validPublic(req.headers['cf-connecting-ip']) || remote;
  }
  if (!trustProxy(remote)) return remote;
  // Railway's edge sets X-Real-IP to the address that connected to it.
  if (isSharedAddress(remote) || setting === 'railway' || setting === 'cloudflare') {
    const real = validPublic(req.headers['x-real-ip']);
    if (real) return real;
  }
  const hops = Math.min(5, Math.max(1, Number(setting) || 1));
  const chain = String(req.headers['x-forwarded-for'] || '').split(',').map(normalizeIp).filter(Boolean);
  const picked = chain.length ? chain[Math.max(0, chain.length - hops)] : normalizeIp(req.headers['x-real-ip'] || '');
  return net.isIP(picked) ? picked : remote;
}
// Bans and "same connection" checks compare IPv6 by its /64 network (one home or phone).
function networkKey(ip) {
  const v = normalizeIp(ip);
  if (net.isIPv6(v)) return v.split(':').slice(0, 4).join(':') + '::/64';
  return v;
}

// ---------- Blocks and budgets ----------
const blocked = new Map(); // ip -> { until, reason }
const strikes = new Map(); // ip -> { count, resetAt }
function isBlocked(ip, nowMs = Date.now()) {
  const b = blocked.get(ip);
  if (!b) return null;
  if (nowMs > b.until) { blocked.delete(ip); return null; }
  return b;
}
function blockIp(ip, minutes, reason) {
  if (!ip || isPrivateAddress(ip) && !process.env.SECURITY_BLOCK_PRIVATE) return;
  blocked.set(ip, { until: Date.now() + minutes * 60000, reason, at: new Date().toISOString() });
}
function unblockIp(ip) { blocked.delete(ip); }
function blockedList(nowMs = Date.now()) {
  return [...blocked.entries()].filter(([, b]) => b.until > nowMs).map(([ip, b]) => ({ ip, ...b, until: new Date(b.until).toISOString() }));
}
// Strikes: rate-limit hits, filter hits and failed sign-ins. Too many in 10 minutes and the
// IP is blocked for 15 minutes.
function strike(ip, weight = 1, nowMs = Date.now()) {
  if (!ip) return false;
  let s = strikes.get(ip);
  if (!s || nowMs > s.resetAt) { s = { count: 0, resetAt: nowMs + 10 * 60000 }; strikes.set(ip, s); }
  s.count += weight;
  if (strikes.size > 50000) for (const [k, v] of strikes) if (nowMs > v.resetAt) strikes.delete(k);
  if (s.count >= 25) {
    s.count = 0;
    // Internal proxy addresses are shared by every visitor and are never blocked (blockIp).
    if (isPrivateAddress(ip) && !process.env.SECURITY_BLOCK_PRIVATE) return false;
    blockIp(ip, 15, 'Too many blocked or failed requests');
    return true;
  }
  return false;
}
function strikesFor(ip, nowMs = Date.now()) { const s = strikes.get(ip); return s && nowMs <= s.resetAt ? s.count : 0; }
// Open connections per IP (slow-connection floods).
const sockets = new Map();
let connectionsSeen = 0;
function trackConnection(socket, maxPerIp = 60) {
  connectionsSeen++;
  const ip = normalizeIp(socket.remoteAddress || '');
  const n = (sockets.get(ip) || 0) + 1;
  sockets.set(ip, n);
  socket.on('close', () => { const left = (sockets.get(ip) || 1) - 1; if (left <= 0) sockets.delete(ip); else sockets.set(ip, left); });
  if (n > maxPerIp && !isPrivateAddress(ip)) { socket.destroy(); return false; }
  return true;
}

// ---------- Request filter ----------
const SCANNER = /(^|\/)(wp-admin|wp-login|wp-content|xmlrpc\.php|phpmyadmin|pma|\.env|\.git|\.svn|\.htaccess|cgi-bin|vendor\/phpunit|actuator|server-status|boaform|HNAP1|\.aws|\.ssh|config\.json|backup\.sql|db\.json)(\/|$)|\.(php|asp|aspx|jsp|cgi)$/i;
// Player pages carry a username, and words such as "Actuator", "PMA" or "HNAP1" are valid
// usernames (Roblox names are copied in), so these exact routes are never scanner paths.
const PLAYER_PATH = /^\/(api\/)?players\/[A-Za-z0-9_]{3,20}(\/(card|compare|marker))?$/;
const BAD_QUERY = /<\s*script|javascript:|\bunion\b[\s\S]{0,20}\bselect\b|\/etc\/passwd|\$\{jndi:|\.\.\/|\.\.%2f|%00|\bsleep\s*\(\s*\d|\bor\s+1\s*=\s*1\b/i;
function filterRequest(req, rawUrl) {
  const method = String(req.method || '').toUpperCase();
  if (!['GET', 'HEAD', 'POST'].includes(method)) return { status: 405, reason: 'Method not allowed' };
  if (String(rawUrl || '').length > 4096) return { status: 414, reason: 'Address too long' };
  let decoded = '';
  try { decoded = decodeURIComponent(String(rawUrl || '').split('?')[0]); } catch { return { status: 400, reason: 'Bad address' }; }
  if (/\0|\\|(^|\/)\.\.(\/|$)/.test(decoded)) return { status: 400, reason: 'Path traversal' };
  if (SCANNER.test(decoded) && !PLAYER_PATH.test(decoded)) return { status: 404, reason: 'Scanner path', quiet: true };
  // A Host header that is not a host name (browsers never send one) cannot be parsed later.
  try { new URL(String(rawUrl || '/'), 'http://' + (req.headers?.host || 'localhost')); } catch { return { status: 400, reason: 'Bad host', quiet: true }; }
  const query = String(rawUrl || '').split('?').slice(1).join('?');
  let q = query;
  try { q = decodeURIComponent(query.replace(/\+/g, ' ')); } catch {}
  if (query && BAD_QUERY.test(q)) return { status: 400, reason: 'Exploit pattern in the address' };
  return null;
}

// ---------- CSRF ----------
// Browsers always send Origin (or at least Referer) with cross-site form posts, so a post
// whose Origin/Referer names another site is refused. Requests without either header come
// from non-browser clients, which cannot ride a visitor's cookies.
function sameOriginRequest(req) {
  const origin = String(req.headers.origin || '') || String(req.headers.referer || '');
  if (!origin || origin === 'null') return !req.headers.origin; // "Origin: null" (sandboxed frames, file://) is refused
  let host = '';
  try { host = new URL(origin).host.toLowerCase(); } catch { return false; }
  const own = new Set([String(req.headers.host || '').toLowerCase()]);
  const remote = normalizeIp(req.socket?.remoteAddress || '');
  if (trustProxy(remote) && req.headers['x-forwarded-host']) own.add(String(req.headers['x-forwarded-host']).split(',')[0].trim().toLowerCase());
  for (const extra of String(process.env.ALLOWED_ORIGINS || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean)) {
    try { own.add(new URL(extra).host); } catch { own.add(extra); }
  }
  return own.has(host);
}

// ---------- Bodies read up front, then one request at a time ----------
function readBody(req, maxBytes = 1_000_000, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0, done = false;
    const finish = (err, value) => { if (done) return; done = true; clearTimeout(timer); err ? reject(err) : resolve(value); };
    const timer = setTimeout(() => { finish(Object.assign(new Error('Request body took too long'), { status: 408 })); req.destroy(); }, timeoutMs);
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) { finish(Object.assign(new Error('Request too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => finish(null, Buffer.concat(chunks)));
    req.on('error', (e) => finish(e));
  });
}
let queue = Promise.resolve();
let queued = 0, abandoned = 0;
// Which queued action the running code belongs to (follows it across awaits).
const taskContext = new AsyncLocalStorage();
// onAbandon runs if the action is stopped at the limit (a request uses it to answer the visitor).
function serialize(fn, timeoutMs = 20000, onAbandon = null) {
  queued++;
  const task = { abandoned: false };
  // Between two queued actions the server first handles waiting network work (new
  // connections, request bodies, page views, timers). Without this a long queue ran back to back
  // in one promise chain and the whole site stood still until it was empty (Release B). Actions
  // still run strictly one at a time.
  const run = queue.then(handleWaitingIo).then(() => new Promise((resolve, reject) => {
    // A stuck handler never holds everyone else up for more than timeoutMs. It is cut off rather
    // than left running next to the following action (audit, October 2026): what it changed in
    // memory is dropped before the next action starts, and from then on it can no longer load or
    // save the database (store.js loadDb/saveDb refuse), so it can never write half its work, or an
    // old copy, over the next action's changes. A slow action that saved before the limit keeps
    // what it saved.
    const timer = setTimeout(() => {
      task.abandoned = true;
      abandoned++;
      try { require('./store').discardUncommitted(); } catch {}
      console.error('[security] an action held the one-at-a-time lock for over ' + timeoutMs + ' ms; it was stopped and its unsaved changes dropped');
      if (onAbandon) { try { onAbandon(); } catch (e) { console.error('[security]', e); } }
      resolve();
    }, timeoutMs);
    // A failed action's half-made changes are dropped before the next one starts, whoever queued
    // it (requests, the payout job, provider syncs). A stopped action's were dropped already, and
    // what it throws later must not touch the action running by then.
    Promise.resolve().then(() => taskContext.run(task, fn)).then((v) => { clearTimeout(timer); resolve(v); }, (e) => {
      clearTimeout(timer);
      if (!task.abandoned) { try { require('./store').discardUncommitted(); } catch {} }
      reject(e);
    });
  })).finally(() => { queued--; });
  queue = run.catch(() => {});
  return run;
}
function queueLength() { return queued; }
// The queued action the calling code belongs to, or null outside one (page views).
function currentTask() { return taskContext.getStore() || null; }
function abandonedCount() { return abandoned; }
// Node takes in only one new connection per turn of its event loop, and while actions are queued
// every turn also runs one action, so visitors arriving on a new connection (page views too)
// waited in the system's connection queue behind every queued action (measured: ~1 connection
// accepted per 170 ms action). Before each action the loop gets more turns, as long as each turn
// brought a new connection in (at most 64). Costs two quick turns when nobody is waiting.
function handleWaitingIo() {
  return new Promise((resolve) => {
    let turns = 0, seen = -1;
    const step = () => { if (seen === connectionsSeen || turns++ >= 64) return resolve(); seen = connectionsSeen; setImmediate(step); };
    setImmediate(step);
  });
}
function connectionCount() { return connectionsSeen; }

// ---------- Security events and alerts ----------
const EVENT_LIMIT = 3000;
const alerted = new Map();
function logEvent(db, { type, severity = 'info', ip = null, userId = null, detail = '' }) {
  if (!db) return null;
  db.securityEvents = Array.isArray(db.securityEvents) ? db.securityEvents : [];
  const nowIso = new Date().toISOString(), key = type + '|' + (ip || '') + '|' + (userId || '');
  const last = db.securityEvents[db.securityEvents.length - 1];
  // Repeats of the same thing within a minute are counted on one row.
  const recent = db.securityEvents.slice(-50).reverse().find((e) => e.key === key && Date.now() - Date.parse(e.lastAt || e.at) < 60000);
  if (recent) { recent.count = (recent.count || 1) + 1; recent.lastAt = nowIso; if (detail) recent.detail = String(detail).slice(0, 300); return recent; }
  const event = { id: 'sec_' + crypto.randomBytes(6).toString('hex'), key, type, severity, ip, userId, detail: String(detail || '').slice(0, 300), count: 1, at: nowIso, lastAt: nowIso };
  db.securityEvents.push(event);
  if (db.securityEvents.length > EVENT_LIMIT) db.securityEvents = db.securityEvents.slice(-EVENT_LIMIT);
  if (!process.env.PF_QUIET_SECURITY_LOG) console.log(JSON.stringify({ security: type, severity, ip, userId, detail: event.detail, at: nowIso }));
  if (severity === 'high' || severity === 'critical') alertOwners(db, event);
  void last;
  return event;
}
// Alert types that arrive in bursts from many addresses: one alert per 10 minutes for the whole
// type, not per address. Every request is still recorded in Admin -> Security.
const ALERT_PER_TYPE = new Set(['bot_api_auth_failed']);
function alertOwners(db, event) {
  const key = event.type + '|' + (ALERT_PER_TYPE.has(event.type) ? '*' : (event.ip || ''));
  if (Date.now() - (alerted.get(key) || 0) < 10 * 60000) return;
  alerted.set(key, Date.now());
  const { notify } = require('./store');
  const roles = require('./roles');
  for (const u of roles.staffWith(db, 'security')) notify(db, u.id, 'security_alert', (event.severity === 'critical' ? 'Critical: ' : 'Security: ') + event.type.replace(/_/g, ' '), event.detail || 'See Admin -> Security.', '/admin/security');
}

// ---------- Ledger seal ----------
// The key comes from LEDGER_SECRET (best: kept outside the data folder) or, when that is not
// set, from data/ledger.key, created on first start. Only the running website reads or
// creates the file (useKeyFile, called from server.js before the database is first loaded).
// There is no temporary key: without a permanent one nothing is sealed or verified, because
// seals made with a throw-away key could never be checked later and would all look edited.
// The key is never replaced: a new key file is made only for data that was never sealed. When
// db.json already holds sealed entries and no key is found (LEDGER_SECRET removed, or the key file
// lost), no new key is made (it would make every seal, two-step secret and stored gift card code
// unreadable): the key must be restored. LEDGER_SECRET set to anything other than an existing
// data/ledger.key is reported at start (keyFileMismatch).
let ledgerKey = null;
let keyFileAllowed = false;
let keySource = 'none';
function keyFile() { return path.join(require('./store').DATA_DIR, 'ledger.key'); }
function useKeyFile() { keyFileAllowed = true; ledgerKey = null; }
function getLedgerKey() {
  if (ledgerKey) return ledgerKey;
  if (process.env.LEDGER_SECRET && String(process.env.LEDGER_SECRET).length >= 16) { keySource = 'env'; return (ledgerKey = String(process.env.LEDGER_SECRET)); }
  if (keyFileAllowed) {
    try {
      const file = keyFile();
      if (fs.existsSync(file)) ledgerKey = fs.readFileSync(file, 'utf8').trim();
      else if (sealedDataExists()) { keySource = 'missing'; return null; }
      else { fs.mkdirSync(path.dirname(file), { recursive: true }); ledgerKey = crypto.randomBytes(32).toString('hex'); fs.writeFileSync(file, ledgerKey, { mode: 0o600 }); }
      keySource = 'file';
      if (ledgerKey) return ledgerKey;
    } catch (err) { console.error('[security] ledger key file:', err.message); }
  }
  keySource = 'none';
  return null;
}
function ledgerKeySource() { getLedgerKey(); return keySource; }
// db.json already holds entries sealed with a key (so a new key must never be made for it).
function sealedDataExists() {
  try { return /"seal":"[0-9a-f]{16}/.test(fs.readFileSync(path.join(require('./store').DATA_DIR, 'db.json'), 'utf8')); } catch { return false; }
}
// LEDGER_SECRET is in use and data/ledger.key also exists with another value: one of them is not
// the key the ledger was sealed with (nothing is changed; the owner restores the right one).
function keyFileMismatch() {
  if (getLedgerKey() === null || keySource !== 'env') return false;
  try { const file = keyFile(); return fs.existsSync(file) && fs.readFileSync(file, 'utf8').trim() !== ledgerKey; } catch { return false; }
}
function hasPermanentKey() { return Boolean(getLedgerKey()); }
// A separate key for another purpose (for example encrypting two-step secrets), derived from
// the permanent ledger key. The ledger key itself is never changed or exposed.
function derivedKey(purpose) {
  const key = getLedgerKey();
  if (!key) return null;
  return Buffer.from(crypto.hkdfSync('sha256', Buffer.from(String(key)), Buffer.from('tokenblox'), Buffer.from(String(purpose)), 32));
}
// Returns null when no permanent key is available: the entry then stays unsealed.
function entrySeal(prev, e) {
  const key = getLedgerKey();
  if (!key) return null;
  // Seal v2 (entries written since the funding classes): every field except the seal itself,
  // in a fixed key order, so the funding class, note, actor and references are covered too.
  if (e.sealV === 2) return crypto.createHmac('sha256', key).update('v2|' + (prev || '') + '|' + canonicalEntry(e)).digest('hex').slice(0, 32);
  return crypto.createHmac('sha256', key).update([prev || '', e.id, e.userId || '', Number(e.amountCents || 0), e.type || '', e.matchId || '', e.tournamentId || '', e.createdAt || ''].join('|')).digest('hex').slice(0, 32);
}
function canonicalEntry(e) {
  const out = {};
  for (const k of Object.keys(e).filter((k) => k !== 'seal' && e[k] !== undefined).sort()) out[k] = e[k];
  return JSON.stringify(out);
}
// Seals every entry that has no seal yet (new entries, and old data the first time).
function sealLedger(db) {
  const ledger = db.ledger || [];
  let changed = false;
  if (!hasPermanentKey()) return false;
  for (let i = 0; i < ledger.length; i++) {
    if (ledger[i].seal) continue;
    ledger[i].seal = entrySeal(i ? ledger[i - 1].seal : '', ledger[i]);
    changed = true;
  }
  return changed;
}
function verifyLedger(db) {
  const ledger = db.ledger || [];
  for (let i = 0; i < ledger.length; i++) {
    if (!ledger[i].seal) return { ok: false, index: i, id: ledger[i].id, reason: 'Transaction ' + (ledger[i].id || '#' + i) + ' was added outside TokenBlox (it has no seal).' };
    if (ledger[i].seal !== entrySeal(i ? ledger[i - 1].seal : '', ledger[i])) return { ok: false, index: i, id: ledger[i].id, reason: 'Transaction ' + ledger[i].id + ' (or one just before it) was changed outside TokenBlox.' };
  }
  // head: true marks a problem with the saved end point only (data/ledger.head): every entry seal
  // above checked out. The PostgreSQL import (lib/financeStore) and "Accept current ledger end" use it.
  const head = readLedgerHead();
  if (ledgerLeftHead(db, head)) return { ok: false, head: true, index: head.count - 1, reason: headMismatchText(head, Number(head.departures || 0) + 1) };
  // An earlier departure, recorded but not yet accepted by the owner, stays reported.
  if (head && head.left) return { ok: false, head: true, index: head.left.count - 1, reason: headMismatchText(head.left, head.departures) };
  return { ok: true, count: ledger.length };
}
// True when the ledger no longer continues the head TokenBlox saved last: it got shorter, or the
// entry at the saved position is a different one (db.json replaced by an older or edited copy).
function ledgerLeftHead(db, head) {
  if (!head || !(head.count > 0)) return false;
  const at = (db.ledger || [])[head.count - 1];
  return !at || at.seal !== head.seal;
}
function headMismatchText(head, times = 1) {
  return 'The ledger is shorter than, or different from, the last one TokenBlox saved (' + head.count + ' transactions on ' + String(head.at || '').slice(0, 16).replace('T', ' ') + ' UTC). db.json may have been replaced by an older copy.' + (Number(times) > 1 ? ' This has happened ' + Number(times) + ' times since the owner last accepted the ledger.' : '');
}
// One departure is identified by the saved end the ledger left.
const departureId = (head) => head.count + ':' + head.seal;
// The newest seal is also written next to db.json (data/ledger.head), so swapping db.json
// for an older copy (to undo spending) is noticed too.
function headFile() { return path.join(require('./store').DATA_DIR, 'ledger.head'); }
function readLedgerHead() {
  if (!keyFileAllowed) return null;
  try { return JSON.parse(fs.readFileSync(headFile(), 'utf8')); } catch { return null; }
}
// The head only moves forward along the same chain. A ledger that got shorter or left the saved
// head is never silently re-baselined: saveDb first records the departure as ledger_tampered (in
// the data it then writes, guardLedgerHead), and only after that write does the head move to the
// ledger's current end, keeping the departure as `left`. So:
//  - the problem stays reported (verifyLedger, so the integrity check and cash.open) until the
//    owner accepts the ledger end or another deliberate reset clears the head (clearLedgerHead:
//    "Accept ledger", "Accept current ledger end", scripts/restore-backup.js, the automatic restore);
//  - a later rollback leaves the moved head, which is a new departure and is reported again.
function writeLedgerHead(db) {
  if (!keyFileAllowed) return;
  const prev = readLedgerHead();
  const ledger = db.ledger || [];
  const now = new Date().toISOString();
  if (ledgerLeftHead(db, prev)) {
    // Not recorded in the data just written (the guard runs before the write): keep the old head,
    // so the next save records it.
    if (db.securityState?.headDeparture !== departureId(prev)) return;
    let n = ledger.length;
    while (n > 0 && !ledger[n - 1].seal) n--;
    putLedgerHead({ count: n, seal: n ? ledger[n - 1].seal : '', at: now, left: { count: prev.count, seal: prev.seal, at: prev.at }, departures: Number(prev.departures || 0) + 1, firstLeftAt: prev.firstLeftAt || now });
    return;
  }
  const last = ledger[ledger.length - 1];
  if (!last?.seal) return;
  if (prev && prev.count === ledger.length && prev.seal === last.seal) return;
  // An unaccepted departure travels with the head until the owner accepts it.
  const incident = prev && prev.left ? { left: prev.left, departures: prev.departures, firstLeftAt: prev.firstLeftAt } : {};
  putLedgerHead({ count: ledger.length, seal: last.seal, at: now, ...incident });
}
// Temp file + rename, so a cut-off write can never leave a head that silently disables the check.
function putLedgerHead(head) {
  const tmp = headFile() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(head), { mode: 0o600 });
  fs.renameSync(tmp, headFile());
}
function ledgerHeadExists() { return Boolean(readLedgerHead()); }
function clearLedgerHead() { try { fs.rmSync(headFile(), { force: true }); } catch {} }
// Called by saveDb before it writes, and by runIntegrity: a ledger that left the saved head is
// reported at once (with the same automatic pause as the integrity check), so the record is in
// that save. Each departure is reported once (db.securityState.headDeparture), whatever was
// reported before: a second rollback after an earlier one is a new departure from the moved head.
function guardLedgerHead(db, head = readLedgerHead()) {
  if (!keyFileAllowed || !ledgerLeftHead(db, head)) return false;
  db.securityState = db.securityState && typeof db.securityState === 'object' ? db.securityState : {};
  if (db.securityState.headDeparture === departureId(head)) return false;
  const issue = { key: 'ledger_tampered', severity: 'critical', head: true, text: headMismatchText(head, Number(head.departures || 0) + 1) };
  const known = Array.isArray(db.securityState.knownIssues) ? db.securityState.knownIssues : [];
  db.securityState.headDeparture = departureId(head);
  db.securityState.knownIssues = [...known.filter((k) => k !== issue.key), issue.key].slice(-500);
  db.securityState.lastIssues = [issue, ...(db.securityState.lastIssues || []).filter((i) => i.key !== issue.key)].slice(0, 50);
  reportIssue(db, issue);
  return true;
}
// "Accept current ledger end" (Admin -> Security, owner): every entry seal checks out and only the
// saved end point differs (db.json was replaced by an older copy, or a save wrote an older copy).
// The ledger's current last entry becomes the saved end. No entry is changed or sealed again, so
// this is allowed with paid Tokens and real-money records too. The route records the audit entry
// and the security event, then runs the integrity check again.
function acceptLedgerHead(db) {
  if (!hasPermanentKey()) return { error: 'The ledger seal key is not available, so the ledger cannot be checked.' };
  const v = verifyLedger(db);
  if (v.ok) return { error: 'The ledger already ends where TokenBlox last saved it.' };
  if (!v.head) return { error: 'A transaction seal does not check out (' + v.reason + '), so the ledger end cannot be accepted.' };
  const before = readLedgerHead();
  clearLedgerHead();
  writeLedgerHead(db);
  if (db.securityState) delete db.securityState.headDeparture;
  return { ok: true, before, after: readLedgerHead() };
}
// The owner accepts the current ledger after checking it (Admin -> Security): every entry is
// sealed again from scratch. Recorded in the audit log by the route.
// Refused once paid (funded) Tokens or real-money records exist: those must never be
// re-blessed after an edit, only corrected with new, linked entries.
function resealAllowed(db) {
  if ((db.ledger || []).some((e) => e.pool && e.pool !== 'promo')) return false;
  if ((db.finance?.journal || []).length) return false;
  return true;
}
function resealLedger(db) {
  if (!resealAllowed(db)) throw new Error('The ledger holds paid Tokens or real-money records, so it cannot be accepted as it is. Correct it with new entries instead.');
  for (const e of db.ledger || []) delete e.seal;
  sealLedger(db);
  clearLedgerHead();
  writeLedgerHead(db);
}

// ---------- Integrity checker ----------
// Looks for anything that would mean Tokens were created or duplicated.
function integrityCheck(db, nowMs = Date.now()) {
  const issues = [];
  const add = (key, severity, text) => issues.push({ key, severity, text });
  // Without the permanent key the seals cannot be checked: say so instead of calling every
  // transaction edited.
  if (!hasPermanentKey()) {
    if (keySource === 'missing') add('ledger_key_unavailable', 'critical', 'The ledger seal key is missing (LEDGER_SECRET is not set and data/ledger.key is gone) but the data was sealed with it. Restore the original key as LEDGER_SECRET; never set a new one. Nothing is sealed or checked until then.');
    else add('ledger_key_unavailable', 'high', 'The ledger seal key (LEDGER_SECRET or data/ledger.key) could not be loaded, so transactions are neither sealed nor checked.');
  }
  else {
    const seal = verifyLedger(db);
    if (!seal.ok) issues.push({ key: 'ledger_tampered', severity: 'critical', text: seal.reason, ...(seal.head ? { head: true } : {}) });
  }
  const sum = (list) => list.reduce((s, e) => s + Number(e.amountCents || 0), 0);
  const byKey = new Map();
  for (const e of db.ledger || []) {
    if (!Number.isFinite(Number(e.amountCents)) || !Number.isInteger(Number(e.amountCents))) add('bad_amount:' + e.id, 'critical', 'Transaction ' + e.id + ' has an invalid amount.');
    if (!e.matchId) continue;
    const k = e.matchId;
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(e);
  }
  for (const [matchId, entries] of byKey) {
    const users = new Set(entries.map((e) => e.userId).filter(Boolean));
    for (const uid of users) {
      const mine = entries.filter((e) => e.userId === uid);
      // One movement can be split over funding pools (entries sharing a groupId): count movements.
      const moves = (type) => new Set(mine.filter((e) => e.type === type).map((e) => e.groupId || e.id)).size;
      const locks = moves('match_lock'), refunds = moves('match_refund'), prizes = moves('match_prize'), reversals = moves('decision_reversal');
      if (refunds > locks) add('double_refund:' + matchId + ':' + uid, 'high', 'A player got more entry refunds than entries in match ' + matchId + '.');
      if (prizes - reversals > 1) add('double_prize:' + matchId + ':' + uid, 'high', 'A player was paid twice for match ' + matchId + '.');
      // Per funding pool, a refund can never return more than was locked.
      const net = {};
      for (const e of mine) if (e.type === 'match_lock' || e.type === 'match_refund') { const p = e.pool || 'promo'; net[p] = (net[p] || 0) + Number(e.amountCents || 0); }
      for (const [p, v] of Object.entries(net)) if (v > 0) add('pool_overrefund:' + matchId + ':' + uid + ':' + p, 'high', 'Match ' + matchId + ' returned more ' + p + ' Tokens to a player than were locked.');
    }
    const paidOut = sum(entries.filter((e) => ['match_prize', 'platform_fee', 'decision_reversal', 'match_refund'].includes(e.type)));
    // Prizes the owner took back after they were spent are recorded as owed (receivables).
    const owedBack = (db.finance?.receivables || []).filter((r) => r.matchId === matchId).reduce((a, r) => a + Number(r.amountCents || 0), 0);
    const lockedIn = -sum(entries.filter((e) => e.type === 'match_lock')) + owedBack;
    if (paidOut > lockedIn + 1) add('overpaid:' + matchId, 'high', 'Match ' + matchId + ' paid out ' + (paidOut - lockedIn) + ' cents more than was locked.');
  }
  // Matches: a captain may report once; everyone holding an entry lock must be in the match.
  const { matchPlayerIds, balanceOf } = require('./store');
  const matchById = new Map((db.matches || []).map((m) => [m.id, m]));
  for (const m of db.matches || []) {
    const reporters = (m.reports || []).map((r) => r.reporterId);
    if (new Set(reporters).size !== reporters.length) add('double_report:' + m.id, 'high', 'Match ' + m.id + ' has two result reports from the same captain.');
  }
  for (const [matchId, entries] of byKey) {
    const m = matchById.get(matchId);
    if (!m) continue;
    const players = new Set(matchPlayerIds(m));
    const held = new Map();
    for (const e of entries) if (e.userId && (e.type === 'match_lock' || e.type === 'match_refund')) held.set(e.userId, (held.get(e.userId) || 0) + Number(e.amountCents || 0));
    for (const [uid, net] of held) if (net < 0 && !players.has(uid)) add('orphan_lock:' + matchId + ':' + uid, 'high', 'An entry is still held from a player who is no longer in match ' + matchId + ' (it would never be returned).');
  }
  // Gift cards: never more uses than allowed, one per player, one ledger credit per use.
  const giftCredits = new Map();
  for (const e of db.ledger || []) if (e.type === 'gift_card_redeem') giftCredits.set(e.id, e);
  for (const card of db.giftCards || []) {
    const uses = card.redemptions || [];
    if (uses.length > Number(card.maxRedemptions || 1)) add('gift_overused:' + card.id, 'high', 'Gift card ' + card.id + ' was used ' + uses.length + ' times (limit ' + Number(card.maxRedemptions || 1) + ').');
    if (new Set(uses.map((r) => r.userId)).size !== uses.length) add('gift_double_redeem:' + card.id, 'high', 'Someone redeemed gift card ' + card.id + ' twice.');
    for (const r of uses) if (r.transactionId && !giftCredits.has(r.transactionId)) add('gift_missing_credit:' + card.id + ':' + r.userId, 'medium', 'A redemption of gift card ' + card.id + ' has no matching transaction.');
  }
  // Token requests: at most one credit each.
  const creditedTx = new Map();
  for (const r of db.tokenPurchaseRequests || []) if (r.transactionId) creditedTx.set(r.transactionId, (creditedTx.get(r.transactionId) || 0) + 1);
  for (const [tx, n] of creditedTx) if (n > 1) add('double_token_request:' + tx, 'high', 'One Token request credit was counted for ' + n + ' requests.');
  // Giveaways: prizes go to the drawn winners, once each.
  const gvPaid = new Map();
  for (const e of db.ledger || []) if (e.type === 'giveaway_prize' && e.giveawayId) { const k = e.giveawayId + '|' + e.userId; gvPaid.set(k, (gvPaid.get(k) || 0) + 1); }
  for (const g of db.giveaways || []) {
    const winners = new Set(g.winnerIds || []);
    for (const [k, n] of gvPaid) {
      const [gid, uid] = k.split('|');
      if (gid !== g.id) continue;
      if (n > 1) add('double_giveaway_prize:' + k, 'high', 'A giveaway prize was paid ' + n + ' times (' + g.title + ').');
      if (!winners.has(uid)) add('giveaway_not_winner:' + k, 'high', 'A giveaway prize went to someone who was not drawn (' + g.title + ').');
    }
  }
  // Tips: what leaves one wallet arrives in the other, never more.
  const tips = new Map();
  for (const e of db.ledger || []) if (e.tipId && (e.type === 'tip_sent' || e.type === 'tip_received')) { const t = tips.get(e.tipId) || { sent: 0, received: 0 }; if (e.type === 'tip_sent') t.sent += -Number(e.amountCents || 0); else t.received += Number(e.amountCents || 0); tips.set(e.tipId, t); }
  for (const [tipId, t] of tips) if (t.received > t.sent) add('tip_overpaid:' + tipId, 'high', 'Tip ' + tipId + ' credited ' + (t.received - t.sent) + ' cents more than was sent.');
  // Funding classes: paid Tokens only appear with a funding source, and never go below zero.
  for (const issue of require('./finance').poolIssues(db)) add(issue.key, issue.severity, issue.text);
  // Payments and the finance journal: every paid credit has a captured payment, nothing is
  // credited twice, and the journal is sealed and balanced.
  for (const issue of require('./payments').integrityIssues(db)) add(issue.key, issue.severity, issue.text);
  // PostgreSQL (when on): its balances must equal the website's.
  for (const issue of require('./financeStore').integrityIssues(db)) add(issue.key, issue.severity, issue.text);
  for (const issue of require('./economy').backingIssues(db)) add(issue.key, issue.severity, issue.text);
  // Escrow, payouts in flight and Real Money on hold against their records (high: alerts, never freezes).
  for (const issue of require('./economy').claimIssues(db)) add(issue.key, issue.severity, issue.text);
  for (const issue of require('./economy').legacyIssues(db)) add(issue.key, issue.severity, issue.text);
  for (const issue of require('./promo').integrityIssues(db)) add(issue.key, issue.severity, issue.text);
  // Wallets below zero (running totals: one pass over the ledger, not one per player).
  for (const u of db.users || []) {
    const bal = balanceOf(db, u.id);
    if (bal < 0) add('negative_balance:' + u.id, 'medium', '@' + (u.username || u.id) + ' has a negative balance (' + (bal / 100) + ' Tokens).');
  }
  const prizesT = new Map();
  for (const e of db.ledger || []) if (e.type === 'tournament_prize' && e.tournamentId) { const k = e.tournamentId + '|' + e.userId; prizesT.set(k, (prizesT.get(k) || 0) + 1); }
  for (const [k, n] of prizesT) if (n > 1) add('double_tournament_prize:' + k, 'high', 'A tournament prize was paid ' + n + ' times (' + k + ').');
  // Fast gains outside staff actions in the last hour.
  const hourAgo = nowMs - 3600000, gains = new Map();
  for (const e of db.ledger || []) {
    if (!e.userId || Date.parse(e.createdAt || 0) < hourAgo || Number(e.amountCents) <= 0) continue;
    if (['admin_adjustment', 'admin_credit', 'test_credit', 'test_purchase_credit', 'match_refund'].includes(e.type)) continue;
    gains.set(e.userId, (gains.get(e.userId) || 0) + Number(e.amountCents));
  }
  const limit = Number(db.settings?.security?.gainAlertCents || 50000);
  for (const [uid, cents] of gains) if (cents > limit) add('fast_gain:' + uid, 'medium', 'A player gained ' + (cents / 100) + ' Tokens in the last hour (alert above ' + (limit / 100) + ').');
  return issues;
}
// Records one new problem and, for an edited ledger, pauses Token actions (switch on Admin -> Security).
function reportIssue(db, issue) {
  logEvent(db, { type: issue.key.split(':')[0], severity: issue.severity, detail: issue.text });
  if (issue.key === 'ledger_tampered' && db.settings?.security?.autoPauseOnTamper !== false) {
    db.settings.maintenance = { ...(db.settings.maintenance || {}), transactions: true, matchCreate: true, matchJoin: true, shop: true, tips: true };
    logEvent(db, { type: 'transactions_paused', severity: 'critical', detail: 'Token transactions, matches, the Shop and tips were paused because the ledger looks edited. Check Admin -> Security, then resume in Admin -> Platform.' });
  }
}
// Runs the checker, records new problems once and, if the ledger was edited by hand, pauses
// Token transactions until the owner looks at it (switch on Admin -> Security).
function runIntegrity(db) {
  // A ledger that left its saved head is recorded by the guard (once per departure), never twice.
  guardLedgerHead(db);
  const issues = integrityCheck(db);
  db.securityState = db.securityState && typeof db.securityState === 'object' ? db.securityState : {};
  const seen = new Set(db.securityState.knownIssues || []);
  let changed = false;
  for (const issue of issues) {
    if (seen.has(issue.key)) continue;
    reportIssue(db, issue);
    changed = true;
  }
  db.securityState.knownIssues = issues.map((i) => i.key).slice(0, 500);
  db.securityState.lastCheckAt = new Date().toISOString();
  db.securityState.lastIssues = issues.slice(0, 50);
  return changed;
}

// ---------- Backups ----------
// Every backup is a gzip of db.json plus (owner decision, October 2026) the uploaded files the
// site serves from the data folder. Files are copied once per distinct content into
// <backups>/files/<sha256>; each backup has a small gzipped list next to its db copy
// (files-db-<time>.json.gz: path -> sha256 and size; the name does not start with db-, so
// nothing mistakes it for a database copy), so an hourly backup with unchanged
// files only reads the folders and compares sizes and change times (file-index.json).
// The ledger key, ledger.head, finance-pending.json and other working files are not uploads
// and are never copied: a restore uses LEDGER_SECRET from the environment.
const BACKUP_FILE_DIRS = ['backgrounds', 'uploads', 'giftcard-images'];
const BACKUP_RE = /^(db|daily)-[0-9TZ-]+\.json\.gz$/;
const MANIFEST_RE = /^files-((?:db|daily)-[0-9TZ-]+\.json\.gz)$/;
const HASH_RE = /^[0-9a-f]{64}$/;
function backupDir() { return process.env.BACKUP_DIR || path.join(require('./store').DATA_DIR, 'backups'); }
function manifestFor(backupFile) {
  const name = path.basename(String(backupFile));
  return BACKUP_RE.test(name) ? path.join(path.dirname(String(backupFile)), 'files-' + name) : null;
}
// A path from a file list may only name a file inside one of the upload folders.
function safeBackupPath(rel) {
  if (typeof rel !== 'string' || !rel || rel.length > 512 || /[\0\\]/.test(rel) || rel.startsWith('/') || path.isAbsolute(rel)) return false;
  const parts = rel.split('/');
  return parts.length >= 2 && BACKUP_FILE_DIRS.includes(parts[0]) && parts.every((p) => p && p !== '.' && p !== '..');
}
function walkFiles(root, rel, out) {
  let entries;
  try { entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch (err) { if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return; throw err; }
  for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const r = rel + '/' + e.name;
    if (e.isDirectory()) walkFiles(root, r, out);
    else if (e.isFile() && safeBackupPath(r)) out.push(r); // links and odd names are never followed
  }
}
function uploadedFiles(dataDir) { const out = []; for (const top of BACKUP_FILE_DIRS) walkFiles(dataDir, top, out); return out; }
function sizeIs(file, bytes) { try { return fs.statSync(file).size === bytes; } catch { return false; } }
// Written under a temporary name and renamed, so a partial file never has the final name.
// Stored copies skip fsync (thousands of uploads on the first backup would stall the server):
// a copy cut short by a power loss has the wrong size and is copied again by the next backup,
// and a restore checks every copy's hash before writing it back.
function writeDurable(file, data, mode, sync = true) {
  const tmp = path.join(path.dirname(file), '.tmp-' + crypto.randomBytes(6).toString('hex'));
  const fd = fs.openSync(tmp, 'w', mode);
  try { fs.writeFileSync(fd, data); if (sync) fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}
// Copies new or changed uploads into the file store and returns the list for this backup.
function snapshotFiles(dir) {
  const dataDir = require('./store').DATA_DIR;
  const storeDir = path.join(dir, 'files');
  const indexFile = path.join(dir, 'file-index.json');
  let index = {};
  try { index = JSON.parse(fs.readFileSync(indexFile, 'utf8')) || {}; } catch {}
  const next = {}, files = {};
  let copied = 0, bytes = 0;
  for (const rel of uploadedFiles(dataDir)) {
    const abs = path.join(dataDir, rel);
    let st;
    try { st = fs.statSync(abs); } catch { continue; } // removed meanwhile
    const prev = index[rel];
    let hash = prev && prev.size === st.size && prev.mtimeMs === st.mtimeMs && prev.ino === st.ino && HASH_RE.test(prev.sha256) && sizeIs(path.join(storeDir, prev.sha256), st.size) ? prev.sha256 : null;
    let size = st.size;
    if (!hash) {
      const data = fs.readFileSync(abs);
      hash = crypto.createHash('sha256').update(data).digest('hex');
      size = data.length;
      const copy = path.join(storeDir, hash);
      if (!sizeIs(copy, size)) { fs.mkdirSync(storeDir, { recursive: true, mode: 0o700 }); writeDurable(copy, data, 0o600, false); copied++; }
    }
    files[rel] = { sha256: hash, bytes: size };
    next[rel] = { size: st.size, mtimeMs: st.mtimeMs, ino: st.ino, sha256: hash };
    bytes += size;
  }
  const text = JSON.stringify(next);
  if (text !== JSON.stringify(index)) { try { writeDurable(indexFile, text, 0o600, false); } catch {} }
  return { files, copied, bytes };
}
// Reads a backup's file list. Throws when any entry could write outside the upload folders.
function readBackupManifest(file) {
  const parsed = JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString('utf8'));
  if (!parsed || parsed.version !== 1 || !parsed.files || typeof parsed.files !== 'object' || Array.isArray(parsed.files)) throw new Error('the file list ' + path.basename(file) + ' is not in a known format');
  for (const [rel, f] of Object.entries(parsed.files)) {
    if (!safeBackupPath(rel)) throw new Error('refused: the file list ' + path.basename(file) + ' names a path outside the upload folders (' + JSON.stringify(rel).slice(0, 80) + ')');
    if (!f || !HASH_RE.test(String(f.sha256)) || !Number.isSafeInteger(f.bytes) || f.bytes < 0) throw new Error('refused: the file list ' + path.basename(file) + ' has a bad entry for ' + rel);
  }
  return parsed.files;
}
// Writes the files of a backup back into the data folder: missing or changed files only.
// Files that are newer than the backup stay unless removeExtra is set. A copy whose content does
// not match its hash is never written (reported as missing).
function restoreBackupFiles(backupFile, { dataDir = require('./store').DATA_DIR, removeExtra = false, files = null } = {}) {
  const manifest = manifestFor(backupFile);
  if (!files && (!manifest || !fs.existsSync(manifest))) return null; // a backup made before files were kept
  const list = files || readBackupManifest(manifest);
  const storeDir = path.join(path.dirname(String(backupFile)), 'files');
  const root = path.resolve(dataDir);
  const out = { total: 0, written: 0, unchanged: 0, missing: [], skipped: [], removed: 0 };
  const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
  for (const [rel, f] of Object.entries(list)) {
    out.total++;
    const dest = path.resolve(root, ...rel.split('/'));
    if (!safeBackupPath(rel) || !dest.startsWith(root + path.sep)) { out.skipped.push(rel); continue; }
    let st = null;
    try { st = fs.lstatSync(dest); } catch {}
    if (st && !st.isFile()) { out.skipped.push(rel); continue; } // never write through a link or over a folder
    if (st && st.size === f.bytes && sha(fs.readFileSync(dest)) === f.sha256) { out.unchanged++; continue; }
    let data;
    try { data = fs.readFileSync(path.join(storeDir, f.sha256)); } catch { out.missing.push(rel); continue; }
    if (sha(data) !== f.sha256) { out.missing.push(rel); continue; }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    writeDurable(dest, data, 0o644);
    out.written++;
  }
  if (removeExtra) {
    for (const rel of uploadedFiles(root)) if (!Object.prototype.hasOwnProperty.call(list, rel)) { fs.rmSync(path.join(root, ...rel.split('/')), { force: true }); out.removed++; }
  }
  return out;
}
function backupNow(reason = 'scheduled') {
  const store = require('./store');
  const dir = backupDir();
  fs.mkdirSync(dir, { recursive: true });
  const raw = fs.existsSync(store.DB_FILE) ? fs.readFileSync(store.DB_FILE) : Buffer.from(JSON.stringify(store.loadDb()));
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = path.join(dir, 'db-' + stamp + '.json.gz');
  // Files first, then the list, then the db copy: a backup is listed only once it is complete.
  const snap = snapshotFiles(dir);
  const manifest = manifestFor(file);
  fs.writeFileSync(manifest, zlib.gzipSync(JSON.stringify({ version: 1, files: snap.files })), { mode: 0o600 });
  fs.writeFileSync(file, zlib.gzipSync(raw), { mode: 0o600 });
  const day = path.join(dir, 'daily-' + stamp.slice(0, 10) + '.json.gz');
  if (!fs.existsSync(day)) { fs.copyFileSync(manifest, manifestFor(day)); fs.copyFileSync(file, day); }
  pruneBackups();
  return { file: path.basename(file), bytes: fs.statSync(file).size, reason, files: Object.keys(snap.files).length, fileBytes: snap.bytes, newFiles: snap.copied };
}
function listBackups() {
  const dir = backupDir();
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => BACKUP_RE.test(f)).map((f) => { const st = fs.statSync(path.join(dir, f)); return { name: f, bytes: st.size, at: st.mtime.toISOString() }; }).sort((a, b) => b.at.localeCompare(a.at));
}
// Number of uploaded files a backup holds (null: made before files were kept, or unreadable).
const fileCounts = new Map();
function backupFileCount(name) {
  const file = backupFile(name);
  const manifest = file && manifestFor(file);
  if (!manifest) return null;
  if (fileCounts.has(name)) return fileCounts.get(name);
  let n = null;
  try { n = Object.keys(readBackupManifest(manifest)).length; } catch {}
  if (fileCounts.size > 300) fileCounts.clear();
  if (n !== null) fileCounts.set(name, n);
  return n;
}
function pruneBackups() {
  const dir = backupDir();
  const files = listBackups();
  const hourly = files.filter((f) => f.name.startsWith('db-')), daily = files.filter((f) => f.name.startsWith('daily-'));
  for (const f of hourly.slice(72)) fs.rmSync(path.join(dir, f.name), { force: true });
  for (const f of daily.slice(30)) fs.rmSync(path.join(dir, f.name), { force: true });
  pruneFileStore(dir);
}
// A file list goes with its db copy; a stored copy goes once no remaining list names it.
// Copies only become unreferenced when a list is removed, so the store is only swept then.
function pruneFileStore(dir) {
  const names = fs.readdirSync(dir);
  const kept = new Set(names.filter((n) => BACKUP_RE.test(n)));
  let removedList = false;
  const lists = [];
  for (const n of names) {
    const m = MANIFEST_RE.exec(n);
    if (!m) continue;
    if (!kept.has(m[1])) { fs.rmSync(path.join(dir, n), { force: true }); removedList = true; } else lists.push(n);
  }
  const storeDir = path.join(dir, 'files');
  if (!removedList || !fs.existsSync(storeDir)) return;
  const referenced = new Set(), seen = new Set();
  for (const n of lists) {
    let raw;
    try { raw = fs.readFileSync(path.join(dir, n)); } catch { return; }
    const key = crypto.createHash('sha256').update(raw).digest('hex');
    if (seen.has(key)) continue; // hourly lists are often identical: read each content once
    seen.add(key);
    let parsed;
    try { parsed = JSON.parse(zlib.gunzipSync(raw).toString('utf8')); } catch { return; } // never delete copies while a list cannot be read
    for (const f of Object.values((parsed && parsed.files) || {})) if (f && HASH_RE.test(String(f.sha256))) referenced.add(f.sha256);
  }
  const hourAgo = Date.now() - 3600000;
  for (const n of fs.readdirSync(storeDir)) {
    const p = path.join(storeDir, n);
    if (HASH_RE.test(n)) { if (!referenced.has(n)) fs.rmSync(p, { force: true }); }
    else if (n.startsWith('.tmp-')) { try { if (fs.statSync(p).mtimeMs < hourAgo) fs.rmSync(p, { force: true }); } catch {} }
  }
}
function backupFile(name) {
  if (!BACKUP_RE.test(String(name))) return null;
  const file = path.join(backupDir(), name);
  return fs.existsSync(file) ? file : null;
}

// ---------- Staff minting limits ----------
// Non-owner staff can create at most settings.security.staffDailyMintCents of new Tokens per
// 24 hours, counting Token adjustments, approved Token requests, gift cards (value x uses) and
// giveaway prizes. The owner has no limit.
const MINT_TYPES = new Set(['admin_adjustment', 'admin_credit', 'test_credit', 'test_purchase_credit']);
function staffMintedCents(db, staffId, nowMs = Date.now(), windowMs = 86400000) {
  const since = nowMs - windowMs;
  let total = 0;
  for (const e of db.ledger || []) if (e.actorUserId === staffId && MINT_TYPES.has(e.type) && Number(e.amountCents) > 0 && Date.parse(e.createdAt || 0) >= since) total += Number(e.amountCents);
  // A disabled card still counts for what was redeemed from it (policy review, October 2026).
  for (const c of db.giftCards || []) if (c.createdByUserId === staffId && Date.parse(c.createdAt || 0) >= since) total += Number(c.amountCents || 0) * (c.disabledAt ? (c.redemptions || []).length : Number(c.maxRedemptions || 1));
  for (const g of db.giveaways || []) if (g.createdByUserId === staffId && Date.parse(g.createdAt || 0) >= since && g.status !== 'cancelled') total += Number(g.prizeCents || 0) * Number(g.winnerCount || 1);
  // Tournament prizes funded from the staff member's budget count too, at their latest funding (security review, October 2026).
  for (const t of db.tournaments || []) if (t.prizeFundedFrom === 'staff:' + staffId && t.status !== 'cancelled' && Date.parse(t.prizeFundedAt || 0) >= since) total += Number(t.prizeFundedCents || 0);
  return total;
}
function staffMintCheck(db, staff, cents, what = 'this') {
  if (!staff || require('./roles').isOwner(staff) || !(Number(cents) > 0)) return '';
  // A personal budget set by the owner (Admin → Finance) applies on top of the daily limit.
  const budget = db.settings?.finance?.staffBudgets?.[staff.id];
  if (budget) {
    const day = staffMintedCents(db, staff.id), month = staffMintedCents(db, staff.id, Date.now(), 30 * 86400000);
    if (day + Number(cents) > Number(budget.dailyCents || 0) || (Number(budget.monthlyCents) > 0 && month + Number(cents) > Number(budget.monthlyCents))) {
      logEvent(db, { type: 'staff_mint_limit', severity: 'high', userId: staff.id, detail: '@' + staff.username + ' tried to create ' + (cents / 100) + ' Tokens (' + what + ') beyond their personal budget.' });
      return 'This would go over your promotional budget (' + (Number(budget.dailyCents || 0) / 100) + ' Tokens per day' + (Number(budget.monthlyCents) > 0 ? ', ' + (Number(budget.monthlyCents) / 100) + ' per 30 days' : '') + '). Ask the owner.';
    }
  }
  const cap = Number(db.settings?.security?.staffDailyMintCents ?? 500000);
  if (!(cap > 0)) return '';
  const used = staffMintedCents(db, staff.id);
  if (used + Number(cents) <= cap) return '';
  logEvent(db, { type: 'staff_mint_limit', severity: 'high', userId: staff.id, detail: '@' + staff.username + ' tried to create ' + (cents / 100) + ' Tokens (' + what + ') with ' + (used / 100) + ' of ' + (cap / 100) + ' already used in 24 hours.' });
  return 'This would go over your daily limit for creating Tokens (' + (cap / 100) + ' Tokens per 24 hours, ' + (Math.max(0, cap - used) / 100) + ' left). Ask the owner.';
}

// ---------- Safe local links ----------
// Only paths on this site: "/x", never "//other.site" or "/\\other.site".
// A GET that changes something (a backup download) must come from a
// TokenBlox page: browsers mark navigations started by another website (Sec-Fetch-Site), and
// a Referer from another host counts too. No header at all (old browsers) is allowed.
function crossSiteNavigation(req) {
  const site = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (site === 'cross-site' || site === 'same-site') return true;
  const ref = String(req.headers.referer || '');
  if (!ref) return false;
  try { return new URL(ref).host !== String(req.headers.host || ''); } catch { return true; }
}
function isLocalPath(value) {
  return typeof value === 'string' && value.length <= 500 && /^\/(?![\/\\])[^\s\x00-\x1f\\]*$/.test(value);
}

// ---------- Support attachments ----------
// Served in a locked-down sandbox: images open inline, anything else downloads, and the file
// name is encoded so any language works (non-Latin names used to crash the response).
function attachmentHeaders(file, size) {
  const mime = String(file.mime || 'application/octet-stream');
  const inline = /^(image\/(png|jpeg|gif|webp)|video\/(mp4|webm))$/.test(mime);
  const name = String(file.name || 'attachment').replace(/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, 120) || 'attachment';
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_');
  return {
    'Content-Type': mime === 'text/plain' ? 'text/plain; charset=utf-8' : mime,
    'Content-Disposition': (inline ? 'inline' : 'attachment') + '; filename="' + ascii + '"; filename*=UTF-8\'\'' + encodeURIComponent(name),
    'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
    'Cross-Origin-Resource-Policy': 'same-origin',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private,no-store',
    ...(size != null ? { 'Content-Length': size } : {})
  };
}

// ---------- Session tokens ----------
// Sessions are stored as a hash of the cookie, so a copy of db.json cannot be used to sign in.
function hashToken(token) { return crypto.createHash('sha256').update(String(token || '')).digest('hex'); }

// ---------- Discord account age (anti-bot) ----------
function discordAccountCreatedAt(discordId) {
  try { return new Date(Number((BigInt(String(discordId)) >> 22n) + 1420070400000n)); } catch { return null; }
}

module.exports = { crossSiteNavigation,
  normalizeIp, isPrivateAddress, isSharedAddress, edgeVerified, edgeRequired, edgeSecret, EDGE_HEADER, clientIp, isBlocked, blockIp, unblockIp, blockedList, strike, trackConnection,
  filterRequest, sameOriginRequest, readBody, serialize, queueLength, currentTask, abandonedCount, connectionCount, logEvent, sealLedger, verifyLedger, entrySeal,
  integrityCheck, runIntegrity, backupNow, listBackups, backupFile, backupDir, backupFileCount, backupManifestFor: manifestFor, readBackupManifest, restoreBackupFiles, BACKUP_FILE_DIRS, hashToken, discordAccountCreatedAt,
  networkKey, useKeyFile, ledgerKeySource, hasPermanentKey, keyFileMismatch, readLedgerHead, writeLedgerHead, ledgerHeadExists, clearLedgerHead, guardLedgerHead, acceptLedgerHead, resealLedger, resealAllowed, derivedKey,
  staffMintedCents, staffMintCheck, isLocalPath, strikesFor, attachmentHeaders
};
