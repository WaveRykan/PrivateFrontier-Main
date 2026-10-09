'use strict';
// Xsolla end to end, in sandbox mode, over HTTP on the real server.js. A local stand-in plays
// Xsolla's API (Pay Station token, refunds) and sends webhooks signed exactly as Xsolla does
// ("Authorization: Signature <sha1(raw body + secret)>"). No network, no real credentials,
// nothing touches data/db.json.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');

const APP = path.join(__dirname, '..');
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-xsolla-'));
const PORT = 5800 + Math.floor(Math.random() * 900);
const LEDGER_SECRET = 'xsolla-smoke-ledger-secret-' + Date.now();
const X = { projectId: '317537', merchantId: '900001', apiKey: 'xsolla-smoke-api-key-' + crypto.randomBytes(6).toString('hex'), secret: 'xsolla-smoke-webhook-secret-' + crypto.randomBytes(6).toString('hex') };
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
const person = (n, username, extra = {}) => ({ id: 'usr_00000000000000' + String(n).padStart(2, '0'), username, displayName: username, discordId: '92000000000000' + String(n).padStart(4, '0'), platformPreference: 'both', mainRegion: 'EU', accountStanding: 'good', connections: { roblox: { connected: true, userId: String(88000 + n), username: username + 'RBX', connectedAt: iso(30 * DAY) } }, onboarding: { completedAt: iso(30 * DAY) }, createdAt: iso(40 * DAY), ...extra });
const U = { owner: person(1, 'Boss', { isAdmin: true, staffRole: 'owner' }), alpha: person(11, 'Alpha'), bravo: person(12, 'Bravo'), charlie: person(13, 'Charlie') };
db.users.push(...Object.values(U));
store.normalizeDb(db);
db.settings.finance = { ...(db.settings.finance || {}), packages: [{ id: 'pkg_5', priceCents: 500, tokens: 500, bonusTokens: 0, active: true }, { id: 'pkg_20', priceCents: 2000, tokens: 2000, bonusTokens: 0, active: true }] };
const sessions = {};
for (const [k, u] of Object.entries(U)) sessions[k] = lib('auth.js').createSession(db, u.id, { ip: '127.0.0.1', userAgent: 'xsolla-smoke' });
fs.writeFileSync(dbFile, JSON.stringify(db, null, 2));

// ---------------- stand-in for Xsolla's API ----------------
const tokens = new Map(); // token → request body
const refundCalls = [];
const fake = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const auth = 'Basic ' + Buffer.from(X.merchantId + ':' + X.apiKey).toString('base64');
    if (req.headers.authorization !== auth) { res.writeHead(401, { 'content-type': 'application/json' }); return res.end('{"http_status_code":401,"message":"Invalid credentials"}'); }
    if (req.method === 'POST' && req.url === '/merchant/v2/merchants/' + X.merchantId + '/token') {
      const b = JSON.parse(body);
      const token = 'tok_' + crypto.randomBytes(12).toString('hex');
      tokens.set(token, b);
      res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ token }));
    }
    const m = req.url.match(/^\/merchant\/v2\/merchants\/\d+\/reports\/transactions\/(\d+)\/refund$/);
    if (req.method === 'PUT' && m) { refundCalls.push({ txid: m[1], body: JSON.parse(body) }); res.writeHead(204); return res.end(); }
    res.writeHead(404); res.end();
  });
});

// ---------------- server ----------------
function boot() {
  child = spawn(process.execPath, ['server.js'], { cwd: SANDBOX, stdio: ['ignore', 'ignore', 'pipe'], env: {
    PATH: process.env.PATH, NODE_ENV: 'development', PORT: String(PORT), LEDGER_SECRET, PF_QUIET_SECURITY_LOG: '1', PF_TEST_NO_COOLDOWNS: '1', PAYOUT_TICK_MS: '1000', PUBLIC_URL: 'https://tokenblox.example',
    TOKENBLOX_SANDBOX: '1', XSOLLA_SANDBOX: '1', XSOLLA_PROJECT_ID: X.projectId, XSOLLA_MERCHANT_ID: X.merchantId, XSOLLA_API_KEY: X.apiKey, XSOLLA_WEBHOOK_SECRET: X.secret, XSOLLA_API_BASE: 'http://127.0.0.1:' + fake.address().port } });
  child.stderr.on('data', (d) => { const t = String(d); if (/Error|TypeError|ReferenceError/.test(t) && !/^\{"security"/.test(t)) serverErrors.push(t.slice(0, 600)); });
  return waitFor(async () => (await request('GET', '/login')).status === 200, 20000, 'server start');
}
async function stop() { if (!child) return; const c = child; child = null; await new Promise((r) => { c.once('exit', r); c.kill('SIGTERM'); }); }
function request(method, pathname, { who = null, form = null, raw = null, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const body = form ? new URLSearchParams(form).toString() : raw;
    const req = http.request({ host: '127.0.0.1', port: PORT, method, path: pathname, headers: { ...(who ? { cookie: 'pf_session=' + sessions[who] } : {}), ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}), ...(body ? { 'content-length': Buffer.byteLength(body) } : {}), ...headers } }, (res) => {
      let data = ''; res.setEncoding('utf8'); res.on('data', (c) => { data += c; }); res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location || '', body: data }));
    });
    req.on('error', reject); if (body) req.write(body); req.end();
  });
}
async function waitFor(fn, ms, what) { const end = Date.now() + ms; while (Date.now() < end) { try { if (await fn()) return; } catch {} await new Promise((r) => setTimeout(r, 150)); } throw new Error('timed out waiting for ' + what); }
const post = (who, p, form = {}) => request('POST', p, { who, form });
const get = (who, p) => request('GET', p, { who });
const msgOf = (r) => { try { return decodeURIComponent(new URL(r.location, 'http://x').searchParams.get('msg') || ''); } catch { return ''; } };
const live = () => JSON.parse(fs.readFileSync(dbFile, 'utf8'));
const finance = lib('finance.js'), journal = lib('journal.js'), economy = lib('economy.js'), security = lib('security.js');
const pools = (d, k) => finance.poolBalances(d, U[k].id);
const order = (d, id) => d.finance.orders.find((o) => o.id === id);

// A webhook exactly as Xsolla sends it.
let txSeq = 700000;
function webhook(payload, { secret = X.secret, signed = true } = {}) {
  const raw = JSON.stringify({ settings: { project_id: Number(X.projectId), merchant_id: Number(X.merchantId) }, ...payload });
  const headers = { 'content-type': 'application/json', ...(signed ? { authorization: 'Signature ' + crypto.createHash('sha1').update(raw + secret).digest('hex') } : {}) };
  return request('POST', '/api/payments/webhook/xsolla', { raw, headers });
}
const paymentFor = (o, { txid = ++txSeq, amount = (o.totalCents || o.priceCents) / 100, currency = 'USD', dryRun = 1 } = {}) => webhook({ notification_type: 'payment', user: { id: o.userId }, purchase: { checkout: { amount, currency }, total: { amount, currency } }, transaction: { id: txid, external_id: o.id, dry_run: dryRun, payment_date: new Date().toISOString() } });

let mfaSecret = null;
async function buy(who, pkg, kind = 'tokens') {
  const r = await post(who, '/wallet/buy', { packageId: pkg, kind, provider: 'xsolla', acceptTerms: '1' });
  const id = (r.location.match(/ord_[a-f0-9]{16}/) || [])[0];
  assert.ok(id && /\/pay$/.test(r.location), 'buy goes to the server-side checkout: ' + r.location + ' ' + msgOf(r));
  return id;
}
async function openCheckout(who, id) {
  const r = await get(who, '/wallet/orders/' + id + '/pay');
  assert.ok([302, 303].includes(r.status), 'redirects to Pay Station: ' + r.status + ' ' + r.location);
  const url = new URL(r.location);
  assert.equal(url.origin + url.pathname, 'https://sandbox-secure.xsolla.com/paystation4/', 'sandbox Pay Station');
  return tokens.get(url.searchParams.get('token'));
}

const passed = [];
async function step(name, fn) { try { await fn(); passed.push(name); } catch (e) { console.error('Xsolla test failed: ' + name); throw e; } }

(async () => {
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  await boot();

  await step('owner two-step code', async () => {
    const r = await post('owner', '/admin/finance/mfa/start', {});
    mfaSecret = (r.body.match(/class="fin-secret"><code>([A-Z2-7 ]+)<\/code>/) || [])[1]?.replace(/ /g, '');
    const mfa = lib('mfa.js');
    const c = await post('owner', '/admin/finance/mfa/confirm', { code: mfa.codeAt(mfaSecret, mfa.stepAt()) });
    assert.match(c.body, /Two-step codes are on/);
  });

  await step('webhook security: unsigned, wrong secret and user validation', async () => {
    let r = await webhook({ notification_type: 'user_validation', user: { id: U.alpha.id } }, { signed: false });
    assert.equal(r.status, 400); assert.equal(JSON.parse(r.body).error.code, 'INVALID_SIGNATURE');
    r = await webhook({ notification_type: 'user_validation', user: { id: U.alpha.id } }, { secret: 'not-the-secret-key' });
    assert.equal(r.status, 400); assert.equal(JSON.parse(r.body).error.code, 'INVALID_SIGNATURE');
    r = await webhook({ notification_type: 'user_validation', user: { id: U.alpha.id } });
    assert.equal(r.status, 204, 'known user');
    r = await webhook({ notification_type: 'user_validation', user: { id: 'usr_ffffffffffffffff' } });
    assert.equal(r.status, 400); assert.equal(JSON.parse(r.body).error.code, 'INVALID_USER');
    r = await webhook({ notification_type: 'user_validation', user: { id: U.alpha.id }, settings: { project_id: 1 } });
    assert.equal(r.status, 400, 'another project is refused');
  });

  let capitalId;
  await step('owner deposit through Xsolla, settled by a confirmed payout report', async () => {
    const r = await post('owner', '/admin/finance/capital', { amount: '500' });
    capitalId = (r.location.match(/ord_[a-f0-9]{16}/) || [])[0];
    assert.ok(capitalId, msgOf(r));
    const t = await openCheckout('owner', capitalId);
    assert.equal(t.settings.mode, 'sandbox');
    assert.equal(t.settings.project_id, 317537);
    assert.equal(t.settings.external_id, capitalId);
    assert.deepEqual(t.purchase.checkout, { amount: 500, currency: 'USD' }, 'the price comes from the server');
    assert.equal(t.user.id.value, U.owner.id);
    assert.equal((await paymentFor(order(live(), capitalId))).status, 204);
    assert.equal(order(live(), capitalId).status, 'captured');
    { const p = economy.position(live()); assert.deepEqual([p.clearing, p.available], [50000, 0], 'clearing money is not settled cash'); }
    const s = await post('owner', '/admin/finance/xsolla/settle', { before: new Date().toISOString().slice(0, 10), payoutRef: 'XS-PAYOUT-2026-10', feePercent: '5' });
    assert.match(msgOf(s), /1 Xsolla payment/, msgOf(s));
    const d = live();
    assert.equal(order(d, capitalId).status, 'cleared');
    assert.equal(journal.balance(d, 'expense:provider_fees'), 2500, 'Xsolla\'s 5% is a TokenBlox cost');
    assert.equal(journal.balance(d, 'equity:owner_capital'), -50000);
  });

  let alphaOrder;
  await step('Token purchase: verified payment → instant backed Tokens, once', async () => {
    alphaOrder = await buy('alpha', 'pkg_20');
    const t = await openCheckout('alpha', alphaOrder);
    assert.deepEqual(t.purchase.checkout, { amount: 20, currency: 'USD' });
    const again = await get('alpha', '/wallet/orders/' + alphaOrder + '/pay');
    assert.equal(new URL(again.location).searchParams.get('token'), [...tokens.entries()].find(([, b]) => b.settings.external_id === alphaOrder)[0], 'the token is reused');
    const r = await paymentFor(order(live(), alphaOrder), { txid: 810001 });
    assert.equal(r.status, 204);
    let d = live();
    assert.equal(order(d, alphaOrder).status, 'captured');
    assert.equal(order(d, alphaOrder).instant, true);
    assert.equal(order(d, alphaOrder).providerTxnId, '810001');
    assert.equal(pools(d, 'alpha').funded, 2000, '20 Tokens, usable at once');
    assert.equal(-journal.balance(d, 'player:' + U.alpha.id + ':token_backing'), 2000, '$20 of backing');
    // Xsolla resends the same webhook (and two copies at once).
    const dup = await Promise.all([paymentFor(order(d, alphaOrder), { txid: 810001 }), paymentFor(order(d, alphaOrder), { txid: 810001 })]);
    assert.deepEqual(dup.map((x) => x.status), [204, 204]);
    d = live();
    assert.equal(pools(d, 'alpha').funded, 2000, 'never credited twice');
    assert.equal(d.finance.paymentEvents.filter((e) => e.provider === 'xsolla' && e.eventId === 'xsolla:810001:payment').length, 1);
    // A second, different transaction for the same paid order is refused.
    const second = await paymentFor(order(d, alphaOrder), { txid: 810002 });
    assert.equal(second.status, 400);
    assert.equal(pools(live(), 'alpha').funded, 2000);
  });

  await step('wrong amount, wrong currency, live payment in sandbox, unknown order', async () => {
    const id = await buy('bravo', 'pkg_20');
    await openCheckout('bravo', id);
    const o = order(live(), id);
    assert.equal((await paymentFor(o, { amount: 2 })).status, 400, 'amount');
    assert.equal((await paymentFor(o, { currency: 'EUR' })).status, 400, 'currency');
    assert.equal((await paymentFor(o, { dryRun: 0 })).status, 400, 'a real payment is refused while sandbox is on');
    assert.equal((await paymentFor({ ...o, id: 'ord_0000000000000000' })).status, 400, 'unknown order');
    assert.equal(order(live(), id).status, 'created', 'nothing applied');
    assert.equal((await paymentFor(o, { txid: 820001 })).status, 204);
    assert.equal(pools(live(), 'bravo').funded, 2000);
  });

  await step('history and Admin → Analytics show the purchase', async () => {
    const t = await get('alpha', '/transactions');
    assert.equal(t.status, 200);
    assert.match(t.body, /20(\.00)? /);
    const f = await get('owner', '/admin/finance');
    assert.match(f.body, /xsolla/);
    assert.match(f.body, /\/api\/payments\/webhook\/xsolla/, 'the webhook URL is shown to the owner');
    assert.doesNotMatch(f.body, new RegExp(X.apiKey + '|' + X.secret), 'credentials are never shown');
    const a = await get('owner', '/admin/analytics?range=all');
    assert.equal(a.status, 200);
    const csv = await get('owner', '/admin/analytics/export.csv?type=journal');
    assert.ok(csv.status === 200 && /payment_captured/.test(csv.body), 'the journal export includes Xsolla payments');
  });

  await step('chargeback after spending → Tokens taken back, exposure, hold, alert', async () => {
    const shop = lib('shop.js');
    const item = shop.ITEMS.find((i) => !i.hidden && i.type === 'avatar' && shop.priceFor(i).priceCents > 0 && shop.priceFor(i).priceCents <= 1000);
    assert.match(msgOf(await post('bravo', '/shop/buy', { type: 'avatar', itemId: item.id, requestKey: 'xs_shop_1' })), /is yours/);
    const o = live().finance.orders.find((x) => x.userId === U.bravo.id && x.status === 'captured');
    const r = await webhook({ notification_type: 'refund', refund_details: { code: 2, reason: 'Chargeback', author: 'Payment system' }, purchase: { checkout: { amount: 20, currency: 'USD' } }, transaction: { id: Number(o.providerTxnId), external_id: o.id, dry_run: 1 } });
    assert.equal(r.status, 204);
    const d = live();
    assert.equal(order(d, o.id).status, 'charged_back');
    assert.equal(pools(d, 'bravo').funded, 0, 'what was left was taken back');
    assert.ok(d.finance.exposures.some((x) => x.orderId === o.id), 'the spent part is a recorded loss');
    assert.ok(d.finance.holds.some((h) => h.userId === U.bravo.id && !h.releasedAt), 'account on hold');
    assert.ok((d.securityEvents || []).some((e) => /chargeback/.test(e.type)), 'owner alert');
    assert.equal((await webhook({ notification_type: 'refund', refund_details: { code: 2 }, transaction: { id: Number(o.providerTxnId), external_id: o.id, dry_run: 1 } })).status, 204, 'a resent refund is fine');
  });

  await step('owner refund: sent to Xsolla once, applied by the signed refund webhook', async () => {
    const id = await buy('charlie', 'pkg_5');
    await openCheckout('charlie', id);
    await paymentFor(order(live(), id), { txid: 830001 });
    assert.equal(pools(live(), 'charlie').funded, 500);
    const r = await post('owner', '/admin/finance/orders/' + id + '/refund', { reason: 'Bought by mistake' });
    assert.match(msgOf(r), /Refund queued/, msgOf(r));
    await waitFor(() => refundCalls.some((c) => c.txid === '830001'), 15000, 'refund sent to Xsolla');
    await waitFor(() => order(live(), id).refundRequest?.status === 'sent', 5000, 'refund marked sent');
    assert.equal(order(live(), id).status, 'captured', 'not refunded until Xsolla confirms');
    const w = await webhook({ notification_type: 'refund', refund_details: { code: 1, reason: 'Requested by the game' }, transaction: { id: 830001, external_id: id, dry_run: 1 } });
    assert.equal(w.status, 204);
    const d = live();
    assert.equal(order(d, id).status, 'refunded');
    assert.equal(pools(d, 'charlie').funded, 0);
    await new Promise((res) => setTimeout(res, 1500));
    assert.equal(refundCalls.filter((c) => c.txid === '830001').length, 1, 'sent once');
  });

  await step('failed payment (anti-fraud), dispute opened and won, partial refund held', async () => {
    // (Charlie is on hold after the refund above, as every refund holds the account for review.)
    assert.match(msgOf(await post('charlie', '/wallet/buy', { packageId: 'pkg_5', kind: 'tokens', provider: 'xsolla', acceptTerms: '1' })), /payment hold/);
    const id = await buy('alpha', 'pkg_5');
    let r = await webhook({ notification_type: 'afs_reject', transaction: { id: 840001, external_id: id, dry_run: 1 }, refund_details: { code: 4 } });
    assert.equal(r.status, 204);
    assert.equal(order(live(), id).status, 'failed');
    const id2 = await buy('alpha', 'pkg_5');
    await paymentFor(order(live(), id2), { txid: 840002 });
    r = await webhook({ notification_type: 'dispute', dispute: { status: 'open' }, transaction: { id: 840002, external_id: id2, dry_run: 1 } });
    assert.equal(r.status, 204);
    assert.equal(order(live(), id2).status, 'disputed');
    assert.ok(live().finance.holds.some((h) => h.orderId === id2 && !h.releasedAt));
    r = await webhook({ notification_type: 'dispute', dispute: { status: 'won' }, transaction: { id: 840002, external_id: id2, dry_run: 1 } });
    assert.equal(r.status, 204);
    assert.equal(order(live(), id2).status, 'captured');
    assert.ok(!live().finance.holds.some((h) => h.orderId === id2 && !h.releasedAt), 'hold released');
    r = await webhook({ notification_type: 'partial_refund', transaction: { id: 840002, external_id: id2, dry_run: 1 } });
    assert.equal(r.status, 204);
    assert.ok(live().finance.holds.some((h) => h.orderId === id2 && !h.releasedAt), 'partial refunds wait for the owner');
    r = await webhook({ notification_type: 'order_paid', order: { id: 1 } });
    assert.equal(r.status, 204, 'unused notification types are acknowledged');
  });

  await step('restart: records intact and consistent', async () => {
    await stop(); await boot();
    const d = live();
    assert.deepEqual(security.integrityCheck(d).filter((i) => i.severity === 'critical'), []);
    assert.deepEqual(economy.backingIssues(d), []);
    assert.deepEqual(journal.verify(d), []);
    assert.equal(pools(d, 'alpha').funded, 2500);
  });

  await stop();
  fake.close();
  if (serverErrors.length) { console.error(serverErrors.join('\n')); throw new Error('the server logged errors'); }
  console.log('TokenBlox Xsolla sandbox tests passed (' + passed.length + ' steps over HTTP, signed webhooks, stand-in Xsolla API)');
})().catch(async (e) => { if (child) child.kill('SIGKILL'); console.error(e); process.exit(1); });
