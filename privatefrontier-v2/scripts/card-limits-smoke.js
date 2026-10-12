'use strict';
// Card-testing limits (lib/cardRisk.js) over HTTP on the real server.js, in sandbox mode, with
// PayDo as the card provider and a local stand-in for PayDo's invoice API. Crypto (Plisio) has no
// such limits (scripts/payment-retry-smoke.js). No network, no real credentials, nothing touches
// data/db.json.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');

const APP = path.join(__dirname, '..');
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-cardlimits-'));
const PORT = 5800 + Math.floor(Math.random() * 900);
const LEDGER_SECRET = 'card-limits-smoke-ledger-secret-' + Date.now();
const PAYDO = { publicKey: 'application-test-public', secret: 'paydo-test-secret-key', token: 'paydo-test-bearer-token-0123456789' };
process.env.LEDGER_SECRET = LEDGER_SECRET;
let child = null;
const serverErrors = [];
function cleanup() {
  if (child && !child.killed) child.kill('SIGKILL');
  try { fs.unlinkSync(path.join(SANDBOX, 'node_modules')); } catch {}
  try { fs.rmSync(SANDBOX, { recursive: true, force: true }); } catch {}
}
process.on('exit', cleanup);

for (const item of ['server.js', 'package.json', 'lib', 'public']) fs.cpSync(path.join(APP, item), path.join(SANDBOX, item), { recursive: true });
fs.mkdirSync(path.join(SANDBOX, 'data'), { recursive: true });
fs.symlinkSync(path.join(APP, 'node_modules'), path.join(SANDBOX, 'node_modules'), 'junction');
const lib = (name) => require(path.join(SANDBOX, 'lib', name));
const store = lib('store.js');
const dbFile = path.resolve(store.DB_FILE);
assert.ok(dbFile.startsWith(SANDBOX + path.sep));

// ---------------- data ----------------
const DAY = 86400000;
const iso = (ago) => new Date(Date.now() - ago).toISOString();
const db = store.defaultDb();
const person = (n, username, extra = {}) => ({ id: 'usr_00000000000000' + String(n).padStart(2, '0'), username, displayName: username, discordId: '93000000000000' + String(n).padStart(4, '0'), platformPreference: 'both', mainRegion: 'EU', accountStanding: 'good', connections: { roblox: { connected: true, userId: String(89000 + n), username: username + 'RBX', connectedAt: iso(30 * DAY) } }, onboarding: { completedAt: iso(30 * DAY) }, createdAt: iso(40 * DAY), ...extra });
const U = { owner: person(1, 'Boss', { isAdmin: true, staffRole: 'owner' }), hotel: person(18, 'Hotel'), india: person(19, 'India'), juliet: person(20, 'Juliet'), kilo: person(21, 'Kilo'), lima: person(22, 'Lima'), mike: person(23, 'Mike', { createdAt: iso(3600000) }) };
db.users.push(...Object.values(U));
store.normalizeDb(db);
db.settings.finance = { ...(db.settings.finance || {}), packages: [{ id: 'pkg_20', priceCents: 2000, tokens: 2000, bonusTokens: 0, active: true }] };
const sessions = {};
for (const [k, u] of Object.entries(U)) sessions[k] = lib('auth.js').createSession(db, u.id, { ip: '127.0.0.1', userAgent: 'card-limits-smoke' });
fs.writeFileSync(dbFile, JSON.stringify(db, null, 2));

// ---------------- stand-in for PayDo's invoice API ----------------
const invoiceCalls = [];
const fake = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const reply = (status, json) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(json)); };
    if (req.headers.authorization !== 'Bearer ' + PAYDO.token) return reply(401, { message: 'Full authentication is required to access this resource.' });
    if (req.method === 'POST' && req.url === '/v1/invoices/create') {
      const b = JSON.parse(body);
      invoiceCalls.push(b.order.id);
      return reply(200, { data: crypto.randomUUID(), status: 1 });
    }
    reply(404, {});
  });
});

// ---------------- server ----------------
function boot() {
  child = spawn(process.execPath, ['server.js'], { cwd: SANDBOX, stdio: ['ignore', 'ignore', 'pipe'], env: {
    PATH: process.env.PATH, NODE_ENV: 'development', PORT: String(PORT), LEDGER_SECRET, PF_QUIET_SECURITY_LOG: '1', PF_TEST_NO_COOLDOWNS: '1', PUBLIC_URL: 'https://tokenblox.example', TRUST_PROXY: '1',
    TOKENBLOX_SANDBOX: '1', TESTPAY_WEBHOOK_SECRET: 'card-limits-smoke-testpay-secret-01',
    PAYDO_PUBLIC_KEY: PAYDO.publicKey, PAYDO_SECRET_KEY: PAYDO.secret, PAYDO_API_TOKEN: PAYDO.token, PAYDO_API_BASE: 'http://127.0.0.1:' + fake.address().port + '/v1' } });
  child.stderr.on('data', (d) => { const t = String(d); if (/Error|TypeError|ReferenceError/.test(t) && !/^\{"security"/.test(t)) serverErrors.push(t.slice(0, 600)); });
  return waitFor(async () => (await request('GET', '/login')).status === 200, 20000, 'server start');
}
async function stop() { if (!child) return; const c = child; child = null; await new Promise((r) => { c.once('exit', r); c.kill('SIGTERM'); }); }
function request(method, pathname, { who = null, form = null, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const body = form ? new URLSearchParams(form).toString() : null;
    const req = http.request({ host: '127.0.0.1', port: PORT, method, path: pathname, headers: { ...(who ? { cookie: 'pf_session=' + sessions[who] } : {}), ...(form ? { 'content-type': 'application/x-www-form-urlencoded', 'content-length': Buffer.byteLength(body) } : {}), ...headers } }, (res) => {
      let data = ''; res.setEncoding('utf8'); res.on('data', (c) => { data += c; }); res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location || '', body: data }));
    });
    req.on('error', reject); if (body) req.write(body); req.end();
  });
}
async function waitFor(fn, ms, what) { const end = Date.now() + ms; while (Date.now() < end) { try { if (await fn()) return; } catch {} await new Promise((r) => setTimeout(r, 150)); } throw new Error('timed out waiting for ' + what); }
const post = (who, p, form = {}) => request('POST', p, { who, form });
const msgOf = (r) => { try { return decodeURIComponent(new URL(r.location, 'http://x').searchParams.get('msg') || ''); } catch { return ''; } };
const live = () => JSON.parse(fs.readFileSync(dbFile, 'utf8'));
const order = (d, id) => d.finance.orders.find((o) => o.id === id);
const opensPayDo = (r) => [302, 303].includes(r.status) && /paydo\.com/.test(r.location);

// The same purchase within the hour goes back to the order already waiting for it
// (scripts/payment-retry-smoke.js); these checks want a new order each time, so the player cancels
// the waiting one first ("Cancel this payment").
const bought = new Set();
async function buy(who) {
  let r = await post(who, '/wallet/buy', { packageId: 'pkg_20', kind: 'tokens', provider: 'paydo', acceptTerms: '1' });
  let id = (r.location.match(/ord_[a-f0-9]{16}/) || [])[0];
  if (id && bought.has(id)) {
    await post(who, '/wallet/orders/' + id + '/cancel', {});
    r = await post(who, '/wallet/buy', { packageId: 'pkg_20', kind: 'tokens', provider: 'paydo', acceptTerms: '1' });
    id = (r.location.match(/ord_[a-f0-9]{16}/) || [])[0];
  }
  if (id) bought.add(id);
  assert.ok(id && /\/pay$/.test(r.location), 'buy goes to the server-side checkout: ' + r.location + ' ' + msgOf(r));
  return id;
}
const pay = (who, id, ip) => request('GET', '/wallet/orders/' + id + '/pay', { who, headers: { 'x-forwarded-for': ip } });

const passed = [];
async function step(name, fn) { try { await fn(); passed.push(name); } catch (e) { console.error('Card limits test failed: ' + name); throw e; } }

(async () => {
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  await boot();
  const CARD = lib('cardRisk.js').CARD;

  await step('per player: the sixth card checkout in an hour is refused before PayDo is asked', async () => {
    const opened = [];
    for (let i = 0; i < CARD.userPerHour; i++) {
      const id = await buy('hotel');
      const r = await pay('hotel', id, '198.51.100.' + (10 + i));
      assert.ok(opensPayDo(r), 'card checkout ' + (i + 1) + ' opens: ' + r.status + ' ' + r.location + ' ' + msgOf(r));
      opened.push(id);
      await post('hotel', '/wallet/orders/' + id + '/cancel', {});
    }
    const calls = invoiceCalls.length;
    const id6 = await buy('hotel');
    const r6 = await pay('hotel', id6, '198.51.100.99');
    assert.match(msgOf(r6), /several card payments in the last hour[\s\S]*Nothing was charged[\s\S]*crypto/);
    assert.equal(invoiceCalls.length, calls, 'PayDo was not asked for the refused checkout');
    assert.ok(!order(live(), id6).checkoutStartedAt, 'the refused order never reached a payment page');
    assert.ok((live().securityEvents || []).some((e) => e.type === 'card_checkout_limited' && e.userId === U.hotel.id), 'the refusal is a security event');
    // A refusal is logged once per player and day, never once per click.
    await pay('hotel', id6, '198.51.100.99');
    assert.equal((live().securityEvents || []).filter((e) => e.type === 'card_checkout_limited' && e.userId === U.hotel.id).length, 1);
    // Reopening a checkout that already has an invoice creates nothing and is never limited.
    const d1 = live(); const o1 = order(d1, opened[0]);
    o1.status = 'created'; delete o1.abandonedAt; delete o1.cancelledAt; delete o1.cancelReason;
    fs.writeFileSync(dbFile, JSON.stringify(d1, null, 2));
    await stop(); await boot();
    const again = await pay('hotel', opened[0], '198.51.100.10');
    assert.ok(opensPayDo(again), 'a checkout with an invoice reopens: ' + again.location + ' ' + msgOf(again));
    assert.equal(invoiceCalls.length, calls, 'reopening asked PayDo for nothing');
  });

  await step('per network: three accounts a day on one public network, never for shared private addresses', async () => {
    const NET = '203.0.113.77';
    for (const who of ['india', 'juliet', 'kilo']) {
      const r = await pay(who, await buy(who), NET);
      assert.ok(opensPayDo(r), who + ' opens a card checkout from the shared network: ' + msgOf(r));
    }
    const before = invoiceCalls.length;
    const idB = await buy('lima');
    const rb = await pay('lima', idB, NET);
    assert.match(msgOf(rb), /limited to 3 accounts a day/);
    assert.equal(invoiceCalls.length, before, 'PayDo was not asked');
    // Behind a private or shared address (Railway's proxy, CGNAT) players are never grouped together.
    const rp = await pay('lima', idB, '100.64.3.9');
    assert.ok(opensPayDo(rp), 'a shared private address is not counted as one network: ' + msgOf(rp));
    // The network mark on an order is a keyed hash, never the address.
    const d = live();
    assert.ok(d.finance.orders.filter((o) => o.checkoutNet).every((o) => /^[0-9a-f]{24}$/.test(o.checkoutNet)), 'network marks are hashes');
    assert.ok(!JSON.stringify(d.finance.orders).includes(NET) && !JSON.stringify(d.finance.orders).includes('198.51.100.'), 'no address is stored on orders');
  });

  await step('risk signal: a new account gets fewer card checkouts on its first day', async () => {
    for (let i = 0; i < CARD.newAccountPerDay; i++) {
      const id = await buy('mike');
      assert.ok(opensPayDo(await pay('mike', id, '192.0.2.' + (40 + i))), 'new account checkout ' + (i + 1));
      await post('mike', '/wallet/orders/' + id + '/cancel', {});
    }
    const r = await pay('mike', await buy('mike'), '192.0.2.60');
    assert.match(msgOf(r), /New accounts can open 3 card payments on their first day/);
  });

  await stop();
  fake.close();
  if (serverErrors.length) { console.error(serverErrors.join('\n')); throw new Error('the server logged errors'); }
  console.log('TokenBlox card-testing limit tests passed (' + passed.length + ' steps over HTTP, PayDo stand-in)');
})().catch(async (e) => { if (child) child.kill('SIGKILL'); console.error(e); process.exit(1); });
