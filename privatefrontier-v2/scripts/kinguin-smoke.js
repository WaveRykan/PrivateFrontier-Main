'use strict';
// Kinguin gift cards (lib/kinguin.js, lib/fx.js) against a local fake Kinguin API and a fake
// ECB file that answer with the payloads documented by Kinguin (Kinguin-eCommerce-API) and the
// ECB. Nothing leaves this machine: no real Kinguin account, balance or purchase is used.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('node:assert/strict');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tbx-kinguin-'));
Object.assign(process.env, {
  LEDGER_SECRET: 'kinguin-smoke-ledger-key-0123456789abcdef', CF_EDGE_SECRET: 'kinguin-smoke-edge-secret-0123456789',
  TOKENBLOX_SANDBOX: '1', TESTPAY_WEBHOOK_SECRET: 'kinguin-smoke-testpay-secret-0123456789',
  KINGUIN_API_KEY: 'kinguin-test-api-key-0123456789', KINGUIN_WEBHOOK_SECRET: 'kinguin-test-webhook-secret-0123456789', KINGUIN_ENV: 'sandbox'
});
delete process.env.NODE_ENV;

// ---------------- the fake Kinguin ----------------
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 7)]);
const fake = {
  products: {}, balance: 100, orders: {}, created: [], createMode: 'ok', keysFor: {}, statusAfterPolls: {}, polls: {}, returns: [], ecbDate: new Date().toISOString().slice(0, 10), ecbRate: '1.1206', calls: []
};
function product(id, over = {}) {
  return { kinguinId: 1000 + Object.keys(fake.products).length, productId: id, name: 'Roblox Gift Card 10 USD', platform: 'Roblox', price: 8.5, qty: 40, textQty: 40, isPreorder: false, regionalLimitations: 'United States', regionId: 2, countryLimitation: [], tags: ['prepaid'], images: { cover: { thumbnail: 'https://cdns.kinguin.net/media/cover.jpg' } }, updatedAt: '2026-10-10T10:00:00+00:00', ...over };
}
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    const send = (status, json, delay = 0) => setTimeout(() => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(json === undefined ? '' : JSON.stringify(json)); }, delay);
    if (url.pathname === '/ecb.xml') { res.writeHead(200, { 'Content-Type': 'text/xml' }); res.end(`<?xml version="1.0"?><gesmes:Envelope><Cube><Cube time='${fake.ecbDate}'><Cube currency='USD' rate='${fake.ecbRate}'/><Cube currency='JPY' rate='177.34'/></Cube></Cube></gesmes:Envelope>`); return; }
    fake.calls.push(req.method + ' ' + url.pathname);
    if (req.headers['x-api-key'] !== process.env.KINGUIN_API_KEY) return send(401, { kind: 'Authorization', status: 401, detail: 'Invalid authentication data.' });
    const p = url.pathname.replace(/^\/esa\/api/, '');
    let m;
    if (req.method === 'GET' && (m = p.match(/^\/v2\/products\/(\w+)$/))) return fake.products[m[1]] ? send(200, fake.products[m[1]]) : send(404, { kind: 'ProductNotFound', status: 404, detail: 'Product not found or out of stock.' });
    if (req.method === 'GET' && p === '/v1/products') { const q = String(url.searchParams.get('name') || '').toLowerCase(); const list = Object.values(fake.products).filter((x) => x.name.toLowerCase().includes(q)); return send(200, { results: list, item_count: list.length }); }
    if (req.method === 'GET' && p === '/v1/balance') return send(200, { balance: fake.balance });
    if (req.method === 'POST' && p === '/v2/order') {
      const b = JSON.parse(body || '{}'), item = b.products?.[0] || {}, prod = fake.products[item.productId];
      const make = () => { const id = 'K' + (Object.keys(fake.orders).length + 100); const o = { orderId: id, orderExternalId: b.orderExternalId, status: 'processing', paymentPrice: item.price, totalPrice: item.price, products: [{ productId: item.productId, qty: 1, price: item.price, keyType: item.keyType || 'text' }], createdAt: new Date().toISOString() }; fake.orders[id] = o; fake.created.push(b.orderExternalId); return o; };
      if (fake.createMode === 'insufficient') return send(400, { kind: 'InsufficientBalance', status: 400, detail: 'There are not enough funds to place an order.' });
      if (fake.createMode === 'unavailable' || !prod || item.price < prod.price) return send(400, { kind: 'ProductUnavailable', status: 400, detail: 'Unable to find any offer matching order request criteria.' });
      if (fake.createMode === 'timeout') { make(); return send(201, {}, 600); } // created, but the answer is too late
      if (fake.createMode === 'error500') return send(500, { kind: 'Error', status: 500, detail: 'Unexpected error.' }); // nothing created
      if (fake.createMode === 'auth401') return send(401, { kind: 'Authentication', status: 401, title: 'Unauthorized', detail: 'Invalid authentication data.' }); // the live API's answer
      if (fake.createMode === 'auth401text') { res.writeHead(401, { 'Content-Type': 'text/plain' }); res.end('Unauthorized'); return; } // a gateway answer without JSON
      if (fake.createMode === 'forbidden403') { res.writeHead(403); res.end(); return; } // empty body
      if (fake.createMode === 'mismatch') { const o = make(); return send(201, { ...o, orderExternalId: 'someone-else' }); }
      return send(201, make());
    }
    if (req.method === 'GET' && p === '/v1/order') { const ext = url.searchParams.get('orderExternalId'); const list = Object.values(fake.orders).filter((o) => o.orderExternalId === ext); return send(200, { results: list, item_count: list.length }); }
    if (req.method === 'GET' && (m = p.match(/^\/v1\/order\/(\w+)$/))) {
      const o = fake.orders[m[1]]; if (!o) return send(404, { kind: 'OrderNotFound', status: 404, detail: 'Order not found.' });
      if (fake.garbleStatus) { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<html>maintenance</html>'); return; }
      fake.polls[o.orderId] = (fake.polls[o.orderId] || 0) + 1;
      const plan = fake.statusAfterPolls[o.orderExternalId];
      if (plan && fake.polls[o.orderId] >= plan.polls) o.status = plan.status; else if (!plan) o.status = 'completed';
      return send(200, o);
    }
    if (req.method === 'GET' && (m = p.match(/^\/v2\/order\/(\w+)\/keys$/))) {
      const o = fake.orders[m[1]]; if (!o) return send(404, { kind: 'OrderNotFound', status: 404 });
      const keys = fake.keysFor[o.orderExternalId] || [{ id: 'key_' + o.orderId, serial: 'ROBLOX-' + o.orderId + '-XXXX-YYYY', type: 'text/plain', name: 'Roblox', productId: o.products[0].productId }];
      return send(200, keys);
    }
    if (req.method === 'POST' && (m = p.match(/^\/v2\/order\/(\w+)\/keys\/return$/))) { fake.returns.push(m[1]); return fake.returns.filter((x) => x === m[1]).length > 1 ? send(400, { kind: 'NoKeysToReturn', status: 400, detail: 'Return keys is not allowed for current resource version.' }) : send(200, [{ id: 'key_' + m[1], status: 'RETURNED' }]); }
    send(404, { kind: 'Http', status: 404 });
  });
});

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  process.env.KINGUIN_API_BASE = 'http://127.0.0.1:' + port + '/esa/api';
  process.env.ECB_RATES_URL = 'http://127.0.0.1:' + port + '/ecb.xml';

  const { defaultDb, normalizeDb, appendLedger } = require('../lib/store');
  const finance = require('../lib/finance');
  const economy = require('../lib/economy');
  const journal = require('../lib/journal');
  const gs = require('../lib/giftshop');
  const location = require('../lib/location');
  const fx = require('../lib/fx');
  const kinguin = require('../lib/kinguin');
  let checks = 0;
  const ok = (c, m) => { assert.ok(c, m); checks++; };
  const eq = (a, b, m) => { assert.deepEqual(a, b, m); checks++; };

  // ---- 1. ECB rate: parsing, exact rounding, staleness, never going back.
  {
    const real = fx.parseEcb(fs.readFileSync(path.join(__dirname, 'fixtures', 'ecb', 'eurofxref-daily.xml'), 'utf8'));
    ok(real && /^\d{4}-\d{2}-\d{2}$/.test(real.date) && real.rateMicros > 500000, 'the real ECB daily file is read: ' + JSON.stringify(real));
    eq(fx.toMicros('1.1206'), 1120600, 'rate as micro-units'); eq(fx.toMicros('1,12'), null, 'only plain decimals'); eq(fx.toMicros('abc'), null, 'garbage refused');
    eq(fx.eurToUsdCents(579, 1120600), 649, '€5.79 × 1.1206 = $6.4883 → $6.49 (rounded up)');
    eq(fx.eurToUsdCents(1000, 1000000), 1000, 'exact amounts stay exact');
    eq(fx.costWithFees(850, 1120600, { feeBps: 300, feeFixedCents: 25 }), 953 + 29 + 25, '€8.50 → $9.53, + 3% ($0.29 rounded up) + $0.25');
    eq(fx.parseEcb('<Cube time=\'2026-10-09\'><Cube currency=\'USD\' rate=\'9.5\'/>'), null, 'an impossible EUR/USD rate is refused');
    const db = defaultDb();
    db.kinguin = { fx: { date: '2026-10-01', rateMicros: 1100000, rate: '1.1', fetchedAt: new Date().toISOString() } };
    ok(fx.usable(db, Date.parse('2026-10-05T12:00:00Z')).ok, '4 days old (a weekend plus a holiday) is still usable');
    ok(fx.usable(db, Date.parse('2026-10-07T12:00:00Z')).error, '6 days old is too old by default');
    db.settings.kinguin = { maxRateAgeDays: 7 };
    ok(fx.usable(db, Date.parse('2026-10-07T12:00:00Z')).ok, 'the owner can allow an older rate (up to 10 days)');
    ok(fx.usable(defaultDb()).error, 'no rate at all: refused');
  }

  // ---------------- a world with players and the store ----------------
  const user = (id, username, extra = {}) => ({ id, username, displayName: username, discordId: '6000000000000000' + id.slice(-2), platformPreference: 'both', mainRegion: 'EU', acceptableRegions: [], accountStanding: 'good', connections: {}, streamerMode: {}, createdAt: new Date(Date.now() - 90 * 86400000).toISOString(), ...extra });
  const db = defaultDb();
  db.users = [user('usr_01', 'Alpha'), user('usr_02', 'Bravo'), user('usr_03', 'Charlie'), user('usr_09', 'Boss', { isAdmin: true, staffRole: 'owner' }), user('usr_08', 'Helper', { isAdmin: true, staffRole: 'admin' })];
  normalizeDb(db);
  const U = (id) => db.users.find((u) => u.id === id);
  const owner = U('usr_09');
  const loadDb = () => db; let saves = 0; const saveDb = () => { saves++; };
  const cleared = (uid, cents) => finance.creditBacked(db, { userId: uid, amountCents: cents, type: 'payment_credit', fromAccount: 'provider:testpay:settled', fundingRef: 'kg_' + uid + '_' + db.ledger.length });
  const spendable = (uid) => finance.spendable(db, uid, ['funded']);
  const balance = (uid) => db.ledger.filter((e) => e.userId === uid).reduce((s, e) => s + e.amountCents, 0);
  const from = (cc) => ({ headers: { 'cf-ipcountry': cc, 'x-tokenblox-edge': process.env.CF_EDGE_SECRET } });
  const seen = (u, cc) => { u.location = null; delete u.residency; location.observe(u, from(cc)); };
  for (const id of ['usr_01', 'usr_02', 'usr_03']) { cleared(id, 10000); seen(U(id), 'US'); }
  appendLedger(db, { legacySeed: true, userId: 'usr_03', amountCents: 5000, type: 'test_credit' });
  const run = (extra = {}) => kinguin.sync(loadDb, saveDb, { timeoutMs: 300, ...extra });
  const ord = (id) => kinguin.state(db).orders.find((o) => o.id === id);
  const sale = (o) => economy.sales(db).find((s) => s.id === o.saleId);
  let keyN = 0; const rk = () => 'rk_' + (++keyN);

  // ---- 2. Setting up: owner only, search, add, price check.
  fake.products.P1roblox10 = product('P1roblox10');
  fake.products.P2steam20 = product('P2steam20', { name: 'Steam Wallet 20 EUR', price: 17.2, platform: 'Steam', regionalLimitations: 'Europe', countryLimitation: ['US', 'CA'] });
  fake.products.P3preorder = product('P3preorder', { name: 'Some Game Preorder', isPreorder: true });
  ok(kinguin.closedReason(db).includes('switched off'), 'off until the owner switches it on');
  const r0 = await kinguin.call('GET', '/v1/products', { query: { name: 'roblox', tags: 'prepaid' } });
  eq(r0.status, 200, 'search through the documented endpoint');
  const found = r0.json.results.map(kinguin.normalizeProduct);
  for (const p of [...found, kinguin.normalizeProduct(fake.products.P2steam20), kinguin.normalizeProduct(fake.products.P3preorder)]) kinguin.state(db).searchCache[p.productId] = { product: p, at: new Date().toISOString() };
  eq(found[0].priceEurCents, 850, 'EUR price in cents'); eq(found[0].cover, 'https://cdns.kinguin.net/media/cover.jpg', 'only Kinguin\'s own image host');
  ok(kinguin.normalizeProduct({ productId: 'x', images: { cover: { thumbnail: 'https://evil.example/a.jpg' } } }).cover === '', 'other image hosts are dropped');
  await fx.refresh(loadDb, saveDb, { force: true });
  eq(fx.current(db).rateMicros, 1120600, 'the ECB rate is loaded by the job');
  const form = (over = {}) => ({ brand: 'Roblox', name: 'Roblox $10 (Kinguin)', category: 'gaming', where: 'US', color: '#2b2d31', priceTokens: '12', maxCostEur: '9.00', limitPerProduct: '10', keyType: 'text', confirmRegion: '1', ...over });
  ok(/needs a price of at least/.test(kinguin.addCard(db, owner, 'P1roblox10', form({ priceTokens: '9' })).error), 'a price below the converted maximum cost is refused');
  ok(kinguin.addCard(db, owner, 'P3preorder', form({ name: 'Preorder' })).error, 'pre-orders cannot be added');
  const added = kinguin.addCard(db, owner, 'P1roblox10', form());
  ok(added.ok, 'added: ' + added.error);
  const card = added.card;
  ok(kinguin.addCard(db, owner, 'P1roblox10', form()).error, 'the same product cannot be added twice');
  ok(gs.updateCard(db, U('usr_08'), card.id, form({ priceTokens: '1' })).error, 'staff other than the owner cannot change a Kinguin card');
  ok(gs.addCodes(db, owner, card.id, 'ABCD-1234').error, 'Kinguin cards never take stocked codes');
  ok(!gs.visible(db).some((c) => c.id === card.id), 'not listed while switched off');
  ok(kinguin.setSettings(db, owner, { enabled: '1', feePercent: '0', feeFixed: '0', maxRateAgeDays: '5', limitPerPlayer: '2' }).ok, 'switched on');
  ok(gs.visible(db).some((c) => c.id === card.id), 'listed once open (sandbox site, sandbox Kinguin)');
  delete process.env.TOKENBLOX_SANDBOX;
  ok(kinguin.closedReason(db).includes('sandbox'), 'sandbox Kinguin never sells on a site that is not in sandbox mode');
  ok(!gs.visible(db).some((c) => c.id === card.id) && gs.buy(db, U('usr_01'), card.id, { requestKey: rk(), req: from('US') }).error, 'and nothing can be bought there');
  process.env.TOKENBLOX_SANDBOX = '1';

  // ---- 3. Happy path: reserve, place once, deliver once, earn.
  {
    const before = spendable('usr_01');
    const key = rk();
    const r = gs.buy(db, U('usr_01'), card.id, { requestKey: key, req: from('US') });
    ok(r.ok && r.order.status === 'queued', 'order queued: ' + r.error);
    eq(spendable('usr_01'), before - 1200, 'Tokens reserved at once');
    eq(sale(r.order).status, 'awaiting_delivery', 'the sale waits for delivery: no revenue yet');
    eq(journal.balance(db, 'deferred:sale:' + r.order.saleId), -1200, 'the backing waits in deferred revenue');
    ok(gs.buy(db, U('usr_01'), card.id, { requestKey: key, req: from('US') }).duplicate, 'a repeated click returns the same order');
    eq(kinguin.openOrdersFor(db, 'usr_01')[0].status, 'Pending', 'the player sees Pending');
    await run();
    const o = ord(r.order.id);
    eq(fake.created.filter((x) => x === o.id).length, 1, 'one Kinguin order, with our id as orderExternalId');
    eq(o.status, 'processing', 'placed');
    await run({ nowMs: Date.now() + 2 * 60000 });
    eq(o.status, 'delivered', 'delivered after Kinguin completed the order');
    eq(sale(o).status, 'delivered', 'the sale is earned only now');
    eq(journal.balance(db, 'deferred:sale:' + o.saleId), 0, 'nothing left deferred');
    eq(o.eurPaidCents, 850, 'Kinguin\'s charge recorded'); eq(o.costUsdCents, 953, 'cost in USD at the locked rate');
    const costEntries = () => db.finance.journal.filter((e) => e.idemKey === 'kinguin:' + o.id + ':cost');
    eq(costEntries().length, 1, 'the supplier cost is booked in the finance journal');
    eq(costEntries()[0].lines.find((l) => l.account === kinguin.COST_ACCOUNT).amount, 953, 'as an expense of $9.53');
    eq(costEntries()[0].lines.find((l) => l.account === kinguin.PREPAID).amount, -953, 'out of the Kinguin balance');
    eq(economy.position(db).expenses.giftcard_supplier_cost, 953, 'the cost reduces estimated profit (economy.position)');
    const d = gs.state(db).deliveries.find((x) => x.kinguinOrderId === o.id);
    ok(d && d.keyKind === 'text' && !JSON.stringify(db).includes('ROBLOX-' + o.kinguinOrderId), 'the key is stored encrypted only');
    ok(gs.reveal(db, U('usr_01'), d.id, { req: from('US') }).ok, 'revealed by its buyer');
    eq(gs.deliveriesFor(db, 'usr_01')[0].code, 'ROBLOX-' + o.kinguinOrderId + '-XXXX-YYYY', 'the code is shown after the reveal');
    ok(gs.reveal(db, U('usr_02'), d.id).error, 'another player cannot reveal it');
    await run({ nowMs: Date.now() + 10 * 60000 });
    eq(gs.state(db).deliveries.filter((x) => x.kinguinOrderId === o.id).length, 1, 'never delivered twice');
    eq(costEntries().length, 1, 'the cost is booked once');
    eq(fake.created.filter((x) => x === o.id).length, 1, 'never ordered twice');
    eq(kinguin.openOrdersFor(db, 'usr_01').length, 0, 'no longer pending');
  }

  // Each failure case: the order fails and exactly the reserved Tokens come back.
  async function failCase(label, setup, expect = /./, extraRuns = 1, after = null) {
    const uid = 'usr_02', before = balance(uid);
    setup();
    const r = gs.buy(db, U(uid), card.id, { requestKey: rk(), req: from('US') });
    ok(r.ok, label + ': bought ' + r.error);
    if (after) after(r.order);
    for (let i = 0; i < extraRuns; i++) await run({ nowMs: Date.now() + (i + 1) * 3 * 60000 });
    const o = ord(r.order.id);
    eq(o.status, 'failed', label + ': failed (' + o.status + ' · ' + (o.history.slice(-1)[0] || {}).note + ')');
    ok(expect.test(o.history.slice(-1)[0].note), label + ': reason ' + o.history.slice(-1)[0].note);
    eq(balance(uid), before, label + ': every Token returned');
    eq(sale(o).status, 'failed', label + ': the sale failed, no revenue');
    eq(kinguin.openOrdersFor(db, uid)[0].status, 'Failed', label + ': the player sees Failed');
    return o;
  }
  // ---- 4. Every refusal Kinguin or the checks can give.
  await failCase('price above the maximum', () => { fake.products.P1roblox10.price = 9.4; }, /above the approved maximum/);
  fake.products.P1roblox10.price = 8.5;
  await failCase('out of stock', () => { fake.products.P1roblox10.textQty = 0; }, /out of stock/);
  fake.products.P1roblox10.textQty = 40;
  await failCase('product gone', () => { fake.products.P1roblox10 = undefined; }, /no stock/);
  fake.products.P1roblox10 = product('P1roblox10');
  const notes = db.notifications?.length || 0;
  await failCase('Kinguin balance too low', () => { fake.balance = 5; }, /balance/);
  ok((db.notifications || []).slice(notes).some((n) => n.userId === 'usr_09' && /balance/i.test(n.title)), 'the owner is told to top up');
  fake.balance = 100;
  await failCase('InsufficientBalance on creation', () => { fake.createMode = 'insufficient'; }, /InsufficientBalance/);
  await failCase('ProductUnavailable on creation', () => { fake.createMode = 'unavailable'; }, /ProductUnavailable/);
  fake.createMode = 'ok';
  await failCase('canceled by Kinguin', () => {}, /canceled/, 2, (o) => { fake.statusAfterPolls[o.id] = { polls: 1, status: 'canceled' }; });
  await failCase('refunded by Kinguin before delivery', () => {}, /refunded/, 2, (o) => { fake.statusAfterPolls[o.id] = { polls: 1, status: 'refunded' }; });

  // ---- 5. No clear answer: looked up, never placed twice; delivered when found.
  {
    fake.createMode = 'timeout';
    const r = gs.buy(db, U('usr_03'), card.id, { requestKey: rk(), req: from('US') });
    await run();
    const o = ord(r.order.id);
    eq(o.status, 'unknown', 'a late answer leaves the order unknown');
    fake.createMode = 'ok';
    await run({ nowMs: Date.now() + 3 * 60000 });
    ok(o.history.some((h) => /Found Kinguin order/.test(h.note)), 'found by orderExternalId');
    eq(o.status, 'delivered', 'and delivered');
    eq(fake.created.filter((x) => x === o.id).length, 1, 'placed exactly once');
  }
  {
    fake.createMode = 'error500';
    const before = balance('usr_03');
    const r = gs.buy(db, U('usr_03'), card.id, { requestKey: rk(), req: from('US') });
    await run();
    const o = ord(r.order.id);
    eq(o.status, 'unknown', 'a server error on creation is not trusted either way');
    fake.createMode = 'ok';
    await run({ nowMs: Date.now() + 3 * 60000 });
    eq(o.status, 'unknown', 'not found yet: still waiting, nothing placed again');
    await run({ nowMs: Date.now() + 31 * 60000 });
    eq(o.status, 'needs_review', 'after 30 minutes the owner decides');
    eq(balance('usr_03'), before - 1200, 'nothing is refunded automatically');
    eq(fake.created.filter((x) => x === o.id).length, 0, 'and nothing was ordered');
    ok(kinguin.orderAction(db, U('usr_08'), o.id, 'release', 'checked dashboard').error, 'only the owner can give Tokens back');
    ok(kinguin.setSettings(db, U('usr_08'), { enabled: '1' }).error && kinguin.addCard(db, U('usr_08'), 'P2steam20', form()).error, 'only the owner can change settings or add products');
    ok(kinguin.orderAction(db, owner, o.id, 'release', 'no').error, 'a reason is required');
    const why = 'Checked the Kinguin dashboard: no order';
    ok(/15 minutes/.test(kinguin.orderAction(db, owner, o.id, 'release', why, Date.now(), { dashboardChecked: true }).error), 'uncertain order: not before 15 minutes after it was sent');
    const t0 = Date.now() + 32 * 60000;
    ok(/3 times/.test(kinguin.orderAction(db, owner, o.id, 'release', why, t0, { dashboardChecked: true }).error), 'not before Kinguin said three times that it has no such order (' + o.notFoundChecks + ')');
    ok(kinguin.orderAction(db, owner, o.id, 'check', '', t0).ok, 'the owner asks to look again');
    await run({ nowMs: t0 + 60000 });
    eq(o.notFoundChecks, 3, 'a third look-up');
    eq(fake.created.filter((x) => x === o.id).length, 0, 'still never placed again');
    ok(/Kinguin dashboard/.test(kinguin.orderAction(db, owner, o.id, 'release', why, t0 + 2 * 60000, {}).error), 'the owner must confirm the dashboard check');
    ok(/older than 15 minutes/.test(kinguin.orderAction(db, owner, o.id, 'release', why, t0 + 20 * 60000, { dashboardChecked: true }).error), 'a stale look-up is not enough');
    eq(balance('usr_03'), before - 1200, 'nothing returned by the refused attempts');
    ok(kinguin.orderAction(db, owner, o.id, 'release', why, t0 + 2 * 60000, { dashboardChecked: true }).ok, 'the owner gives the Tokens back after the verified checks');
    eq(balance('usr_03'), before, 'every Token returned once');
    ok(!o.costBookedAt, 'no order existed at Kinguin: no cost booked');
    ok(kinguin.orderAction(db, owner, o.id, 'release', 'Checked the Kinguin dashboard again', t0 + 3 * 60000, { dashboardChecked: true }).error, 'and never twice');
  }
  // ---- 6. A restart while placing an order.
  {
    const r = gs.buy(db, U('usr_03'), card.id, { requestKey: rk(), req: from('US') });
    const o = ord(r.order.id);
    o.status = 'submitting'; o.updatedAt = new Date(Date.now() - 5 * 60000).toISOString(); o.unknownSince = null;
    await run();
    eq(o.status, 'unknown', 'an in-flight creation after a restart is looked up, not placed again');
    eq(fake.created.filter((x) => x === o.id).length, 0, 'nothing was sent twice');
    ok(kinguin.orderAction(db, owner, o.id, 'release', 'Restart test: nothing at Kinguin', Date.now(), { dashboardChecked: true }).error, 'an order interrupted by a restart cannot be given back at once');
    o.submittedAt = new Date(Date.now() - 20 * 60000).toISOString(); o.notFoundChecks = 3; o.lastNotFoundAt = new Date().toISOString();
    ok(kinguin.orderAction(db, owner, o.id, 'release', 'Restart test: nothing at Kinguin', Date.now(), { dashboardChecked: true }).ok, 'given back after the checks');
  }

  // ---- 7. Keys that fail the checks wait for the owner; image keys work when allowed.
  {
    const mk = (keys, keyType = 'text') => { card.kinguin.keyType = keyType; const r = gs.buy(db, U('usr_02'), card.id, { requestKey: rk(), req: from('US') }); fake.keysFor[r.order.id] = keys; return r.order.id; };
    db.settings.kinguin.limitPerPlayer = 50; card.kinguin.limitPerProduct = 1000;
    const empty = mk([{ id: 'k1', serial: '   ', type: 'text/plain', productId: 'P1roblox10' }]);
    const two = mk([{ id: 'k2', serial: 'A-1', type: 'text/plain' }, { id: 'k3', serial: 'A-2', type: 'text/plain' }]);
    const imgWhenText = mk([{ id: 'k4', serial: PNG.toString('base64'), type: 'image/png' }]);
    const fakeImg = mk([{ id: 'k5', serial: Buffer.from('not a png at all').toString('base64'), type: 'image/png' }], 'any');
    const goodImg = mk([{ id: 'k6', serial: PNG.toString('base64'), type: 'image/png' }], 'any');
    await run(); await run({ nowMs: Date.now() + 2 * 60000 });
    for (const [id, why] of [[empty, 'empty'], [two, '2 keys'], [imgWhenText, 'image for text only'], [fakeImg, 'wrong signature']]) eq(ord(id).status, 'needs_review', 'held for the owner: ' + why);
    ok(ord(empty).rawKeys?.length === 1 && !JSON.stringify(ord(two)).includes('A-1'), 'bad keys are kept encrypted for the owner');
    ok(kinguin.orderAction(db, owner, empty, 'deliver', 'Checked by hand').error, 'an empty key cannot be delivered by hand');
    ok(kinguin.orderAction(db, owner, imgWhenText, 'deliver', 'Image is fine for this card').ok, 'the owner can deliver a key the checks were unsure about');
    eq(ord(goodImg).status, 'delivered', 'a real image key is delivered');
    const d = gs.state(db).deliveries.find((x) => x.kinguinOrderId === goodImg);
    ok(gs.reveal(db, U('usr_02'), d.id, { req: from('US') }).ok, 'image key revealed');
    ok(kinguin.readImageKey(d).equals(PNG), 'the image key is stored encrypted in the database (so it is in every backup) and read back exactly');
    ok(!JSON.stringify(db).includes(PNG.toString('base64')), 'never in plain form');
    ok(gs.deliveriesFor(db, 'usr_02').find((x) => x.id === d.id).imageKey, 'shown through its own route');
    ok(/TokenBlox pays its cost/.test(kinguin.orderAction(db, owner, empty, 'release', 'Bad key from the supplier').error), 'a placed Kinguin order: the owner must accept that TokenBlox pays its cost');
    for (const id of [empty, two, fakeImg]) ok(kinguin.orderAction(db, owner, id, 'release', 'Bad key from the supplier', Date.now(), { absorbCost: true }).ok, 'given back with the cost accepted');
    ok([empty, two, fakeImg].every((id) => ord(id).costBookedAt && ord(id).refundCheckAfter), 'their Kinguin cost is booked and watched for a Kinguin refund');
    card.kinguin.keyType = 'text';
  }

  // ---- 8. Returns: one request per order, within 24 hours.
  {
    const delivered = kinguin.state(db).orders.find((o) => o.status === 'delivered' && o.kinguinOrderId);
    ok(kinguin.orderAction(db, owner, delivered.id, 'return', 'Player says the code was used').ok, 'return requested');
    ok(kinguin.orderAction(db, owner, delivered.id, 'return', 'Again').error, 'only one return request per order');
    await run();
    eq(delivered.returnRequest.status, 'answered', 'sent once by the job'); eq(delivered.returnRequest.keys[0].status, 'RETURNED', 'Kinguin\'s answer recorded');
    eq(fake.returns.filter((x) => x === delivered.kinguinOrderId).length, 1, 'sent exactly once');
    ok(delivered.refundCheckAfter, 'the order is watched for Kinguin\'s refund');
    const prepaid = kinguin.booksBalance(db);
    await run({ nowMs: Date.now() + 6 * 60000 });
    ok(!delivered.costReversedAt && delivered.refundCheckAfter, 'not refunded yet: still watched');
    fake.statusAfterPolls[delivered.id] = { polls: 0, status: 'refunded' };
    const n0 = db.notifications.length;
    await run({ nowMs: Date.now() + 40 * 60000 });
    ok(delivered.costReversedAt && !delivered.refundCheckAfter, 'Kinguin refunded: the cost is booked back');
    eq(kinguin.booksBalance(db), prepaid + delivered.costUsdCents, 'the Kinguin balance in the books grows back');
    ok(db.notifications.slice(n0).some((n) => n.userId === 'usr_09' && /refunded/.test(n.title)), 'the owner is told');
    await run({ nowMs: Date.now() + 80 * 60000 });
    eq(db.finance.journal.filter((e) => e.idemKey === 'kinguin:' + delivered.id + ':cost-reversal').length, 1, 'booked back once');
    const old = kinguin.state(db).orders.find((o) => o.status === 'delivered' && o.id !== delivered.id && !o.returnRequest);
    old.deliveredAt = new Date(Date.now() - 25 * 3600000).toISOString();
    ok(/24 hours/.test(kinguin.orderAction(db, owner, old.id, 'return', 'Too late').error), 'no return after 24 hours (Kinguin\'s rule)');
  }

  // ---- 9. Limits, countries, the rate and the kinds of Tokens.
  {
    db.settings.kinguin.limitPerPlayer = 1;
    kinguin.state(db).orders.forEach((o) => { if (o.userId === 'usr_01') o.createdAt = new Date(Date.now() - 2 * 86400000).toISOString(); });
    ok(gs.buy(db, U('usr_01'), card.id, { requestKey: rk(), req: from('US') }).ok, 'first of the day');
    ok(/limit of 1/.test(gs.buy(db, U('usr_01'), card.id, { requestKey: rk(), req: from('US') }).error), 'per-player daily limit');
    db.settings.kinguin.limitPerPlayer = 50;
    card.kinguin.limitPerProduct = kinguin.state(db).orders.filter((o) => o.cardId === card.id && o.status !== 'failed' && Date.now() - Date.parse(o.createdAt) < 86400000).length;
    ok(/sold out for today/.test(gs.buy(db, U('usr_02'), card.id, { requestKey: rk(), req: from('US') }).error), 'per-product daily limit');
    card.kinguin.limitPerProduct = 1000;
    seen(U('usr_02'), 'DE');
    eq(gs.buy(db, U('usr_02'), card.id, { requestKey: rk(), req: from('DE') }).error, gs.NOT_AVAILABLE, 'TokenBlox\'s places: a US card is refused in Germany');
    const steam = kinguin.addCard(db, owner, 'P2steam20', form({ name: 'Steam €20 (Kinguin)', where: 'GLOBAL', priceTokens: '25', maxCostEur: '18' })).card;
    seen(U('usr_02'), 'US');
    eq(gs.buy(db, U('usr_02'), steam.id, { requestKey: rk(), req: from('US') }).error, gs.NOT_AVAILABLE, 'Kinguin\'s excluded countries are refused even on a Global card');
    seen(U('usr_02'), 'DE');
    ok(gs.buy(db, U('usr_02'), steam.id, { requestKey: rk(), req: from('DE') }).ok, 'allowed where both allow it');
    U('usr_02').location = null;
    eq(gs.buy(db, U('usr_02'), steam.id, { requestKey: rk(), req: { headers: {} } }).error, gs.NEEDS_COUNTRY, 'no verified country: refused when Kinguin excludes any country');
    kinguin.state(db).fx.date = '2020-01-01';
    ok(/paused/.test(gs.buy(db, U('usr_01'), card.id, { requestKey: rk(), req: from('US') }).error), 'refused while the ECB rate is too old');
    await fx.refresh(loadDb, saveDb, { force: true });
    const lonely = 'usr_04';
    db.users.push(user(lonely, 'Delta')); normalizeDb(db); seen(U(lonely), 'US');
    appendLedger(db, { legacySeed: true, userId: lonely, amountCents: 5000, type: 'test_credit' });
    ok(/available Tokens/.test(gs.buy(db, U(lonely), card.id, { requestKey: rk(), req: from('US') }).error), 'legacy Tokens cannot buy');
    const tx = finance.credit(db, { userId: lonely, amountCents: 5000, type: 'payment_credit', pool: 'funded_pending', fundingRef: 'kg_pending_1' });
    journal.post(db, { kind: 'test_clearing', lines: [{ account: 'provider:testpay:clearing', currency: 'USD', amount: 5000 }, { account: 'player:' + lonely + ':token_backing', currency: 'USD', amount: -5000 }] });
    ok(tx && /available Tokens/.test(gs.buy(db, U(lonely), card.id, { requestKey: rk(), req: from('US') }).error), 'Tokens still clearing cannot buy');
    ok(require('../lib/promo').balance(db, lonely) === 0, 'Bonus Tokens are a separate ledger and are never offered here');
    // Kinguin switched off while an order waits: the Tokens come back before anything is placed.
    const r = gs.buy(db, U('usr_01'), steam.id, { requestKey: rk(), req: from('DE') });
    ok(r.error, 'US player cannot buy the EU card');
    seen(U('usr_01'), 'DE');
    const waiting = gs.buy(db, U('usr_01'), steam.id, { requestKey: rk(), req: from('DE') });
    ok(waiting.ok, 'queued');
    db.settings.kinguin.enabled = false;
    await run();
    eq(ord(waiting.order.id).status, 'failed', 'switched off before placing: Tokens returned');
    db.settings.kinguin.enabled = true;
  }

  // ---- 10. Webhooks: the secret, duplicates, out of order, product updates.
  {
    const H = (name, secret = process.env.KINGUIN_WEBHOOK_SECRET) => ({ 'x-event-name': name, 'x-event-secret': secret });
    eq(kinguin.webhook(db, H('order.status', 'wrong-secret-0123456789abcdef0'), '{}').status, 401, 'a wrong secret is refused');
    eq(kinguin.webhook(db, { 'x-event-name': 'order.status' }, '{}').status, 401, 'no secret is refused');
    const r = gs.buy(db, U('usr_02'), card.id, { requestKey: rk(), req: from('US') });
    seen(U('usr_02'), 'US');
    const r2 = r.ok ? r : gs.buy(db, U('usr_02'), card.id, { requestKey: rk(), req: from('US') });
    fake.statusAfterPolls[r2.order.id] = { polls: 99, status: 'completed' };
    await run();
    const o = ord(r2.order.id);
    eq(o.status, 'processing', 'placed and processing');
    o.checkAfter = new Date(Date.now() + 3600000).toISOString();
    const body = (status, at) => JSON.stringify({ orderId: o.kinguinOrderId, orderExternalId: o.id, status, updatedAt: at });
    eq(kinguin.webhook(db, H('order.status'), body('completed', '2026-10-10T12:00:02+00:00')).status, 204, 'accepted with 204');
    ok(Date.parse(o.checkAfter) <= Date.now(), 'the order is checked at the next run');
    eq(kinguin.webhook(db, H('order.status'), body('completed', '2026-10-10T12:00:02+00:00')).duplicate, true, 'a repeated webhook is a duplicate');
    kinguin.webhook(db, H('order.status'), body('processing', '2026-10-10T12:00:01+00:00'));
    eq(o.webhookStatus, 'completed', 'an older webhook arriving late does not win');
    eq(o.status, 'processing', 'a webhook alone never changes an order');
    fake.statusAfterPolls[o.id] = { polls: 0, status: 'completed' };
    await run();
    eq(o.status, 'delivered', 'delivered after the job read Kinguin\'s real state');
    eq(kinguin.webhook(db, H('product.update'), JSON.stringify({ kinguinId: 1, productId: 'P1roblox10', qty: 3, textQty: 2, updatedAt: '2026-10-10T13:00:00+00:00' })).status, 204);
    eq(card.kinguin.product.textQty, 2, 'stock updated from the product webhook');
    ok(card.kinguin.refreshNow, 'and the product is read again at the next run');
    kinguin.webhook(db, H('product.update'), JSON.stringify({ productId: 'P1roblox10', qty: 9, textQty: 9, updatedAt: '2026-10-10T12:00:00+00:00' }));
    eq(card.kinguin.product.textQty, 2, 'an older product update is ignored');
    eq(kinguin.webhook(db, H('something.else'), '{"x":1}').status, 204, 'an event TokenBlox does not use: 204 so Kinguin does not retry it');
    ok(kinguin.state(db).webhookEvents.some((e) => e.name === 'something.else' && e.known === false), 'and it is logged for the owner');
    eq(kinguin.webhook(db, H('order.status'), 'not json').status, 400, 'a body that is not JSON is refused');
    // order.complete (Kinguin's older event, still offered in the dashboard): no status field.
    const r3 = gs.buy(db, U('usr_02'), card.id, { requestKey: rk(), req: from('US') });
    fake.statusAfterPolls[r3.order.id] = { polls: 99, status: 'completed' };
    await run();
    const o3 = ord(r3.order.id);
    eq(o3.status, 'processing', 'placed');
    o3.checkAfter = new Date(Date.now() + 3600000).toISOString();
    eq(kinguin.webhook(db, H('order.complete'), JSON.stringify({ orderId: o3.kinguinOrderId, orderExternalId: o3.id, updatedAt: '2026-10-10T14:00:00+00:00' })).status, 204, 'order.complete accepted');
    ok(Date.parse(o3.checkAfter) <= Date.now() && o3.webhookStatus === 'completed', 'order.complete makes the job look at once');
    eq(kinguin.webhook(db, H('order.complete'), JSON.stringify({ orderId: o3.kinguinOrderId, orderExternalId: o3.id, updatedAt: '2026-10-10T14:00:00+00:00' })).duplicate, true, 'a repeated order.complete is a duplicate');
    fake.statusAfterPolls[o3.id] = { polls: 0, status: 'completed' };
    await run();
    eq(o3.status, 'delivered', 'delivered after order.complete');
  }

  // ---- 10b. Live-API answers, owner top-ups and the connection check.
  {
    const before = balance('usr_01');
    fake.createMode = 'auth401';
    const a = gs.buy(db, U('usr_01'), card.id, { requestKey: rk(), req: from('US') });
    seen(U('usr_01'), 'US');
    const aa = a.ok ? a : gs.buy(db, U('usr_01'), card.id, { requestKey: rk(), req: from('US') });
    await run();
    eq(ord(aa.order.id).status, 'failed', 'a 401 "Authentication" answer (the live API\'s wording) means no order: Tokens returned');
    eq(balance('usr_01'), before, 'every Token back');
    // 401 and 403 answers without a JSON body (a gateway or proxy page): no order, Tokens back, no crash.
    for (const mode of ['auth401text', 'forbidden403']) {
      fake.createMode = mode;
      const b0 = balance('usr_01');
      const x = gs.buy(db, U('usr_01'), card.id, { requestKey: rk(), req: from('US') });
      ok(x.ok, mode + ': bought ' + x.error);
      await run();
      const xo = ord(x.order.id);
      eq(xo.status, 'failed', mode + ': a ' + mode.slice(-3) + ' without JSON means no order (' + (xo.history.slice(-1)[0] || {}).note + ')');
      ok(/Kinguin refused the order \(HTTP 40[13]\)/.test(xo.history.slice(-1)[0].note), mode + ': the reason names the HTTP status');
      eq(balance('usr_01'), b0, mode + ': every Token back');
      eq(fake.created.filter((id) => id === xo.id).length, 0, mode + ': nothing ordered');
    }
    // A status answer that is not JSON changes nothing and does not stop the job.
    fake.createMode = 'ok';
    const g = gs.buy(db, U('usr_01'), card.id, { requestKey: rk(), req: from('US') });
    await run();
    eq(ord(g.order.id).status, 'processing', 'placed');
    fake.garbleStatus = true;
    await run({ nowMs: Date.now() + 2 * 60000 });
    eq(ord(g.order.id).status, 'processing', 'a non-JSON status answer leaves the order as it was');
    fake.garbleStatus = false;
    await run({ nowMs: Date.now() + 4 * 60000 });
    eq(ord(g.order.id).status, 'delivered', 'and it is delivered once Kinguin answers properly');
    fake.createMode = 'mismatch';
    const m = gs.buy(db, U('usr_01'), card.id, { requestKey: rk(), req: from('US') });
    await run();
    eq(ord(m.order.id).status, 'needs_review', 'an answer for a different order id waits for the owner, nothing delivered');
    ok(!gs.state(db).deliveries.some((d) => d.kinguinOrderId === m.order.id), 'no delivery');
    ok(kinguin.orderAction(db, owner, m.order.id, 'release', 'Mismatched answer', Date.now(), { absorbCost: true }).ok, 'given back by the owner');
    fake.createMode = 'ok';
    // Top-ups: owner only, a fresh two-step code, one per reference.
    const books = kinguin.booksBalance(db);
    ok(kinguin.recordTopUp(db, U('usr_08'), { amountUsd: '50', source: 'owner', reference: 'KG-1' }, { mfaFresh: true }).error, 'only the owner records top-ups');
    ok(/two-step/.test(kinguin.recordTopUp(db, owner, { amountUsd: '50', source: 'owner', reference: 'KG-1' }).error), 'a fresh two-step code is required');
    ok(kinguin.recordTopUp(db, owner, { amountUsd: '0', source: 'owner', reference: 'KG-1' }, { mfaFresh: true }).error, 'the amount must be positive');
    ok(kinguin.recordTopUp(db, owner, { amountUsd: '50', source: 'owner', reference: 'K' }, { mfaFresh: true }).error, 'a reference is required');
    const cap = economy.position(db).ownerCapital;
    ok(kinguin.recordTopUp(db, owner, { amountUsd: '50', amountEur: '44.6', source: 'owner', reference: 'KG-TOPUP-1' }, { mfaFresh: true }).ok, 'top-up from the owner\'s own money');
    eq(kinguin.booksBalance(db), books + 5000, 'the books follow the Kinguin balance');
    eq(economy.position(db).ownerCapital, cap + 5000, 'recorded as owner capital');
    ok(/already recorded/.test(kinguin.recordTopUp(db, owner, { amountUsd: '50', source: 'owner', reference: 'kg-topup-1' }, { mfaFresh: true }).error), 'the same reference cannot be recorded twice');
    ok(kinguin.recordTopUp(db, owner, { amountUsd: '50', source: 'provider:nowhere:settled', reference: 'KG-2' }, { mfaFresh: true }).error, 'an unknown source is refused');
    const src = kinguin.topUpSources(db)[0];
    if (src) {
      const huge = String((economy.position(db).available + 100) / 100);
      ok(/available above the reserve|holds only/.test(kinguin.recordTopUp(db, owner, { amountUsd: huge, source: src.account, reference: 'KG-3' }, { mfaFresh: true }).error), 'business money only above the player-money reserve');
    }
    // The connection check reads only (balance, catalog, one product).
    const posts = fake.calls.filter((c) => c.startsWith('POST')).length;
    const cc = await kinguin.connectionCheck(db);
    ok(cc.steps.length === 3 && cc.steps.every((x) => x.ok), 'connection check: ' + JSON.stringify(cc.steps));
    eq(cc.balanceEurCents, 10000, 'balance read');
    eq(fake.calls.filter((c) => c.startsWith('POST')).length, posts, 'the connection check sends nothing but GET');
  }

  // ---- 11. The books balance and nothing was minted.
  {
    const lines = (db.finance.journal || []);
    const sums = {};
    for (const e of lines) for (const l of e.lines) sums[l.currency] = (sums[l.currency] || 0) + l.amount;
    ok(Object.values(sums).every((v) => v === 0), 'every journal entry balances: ' + JSON.stringify(sums));
    eq(finance.poolIssues ? finance.poolIssues(db).length : 0, 0, 'no paid Tokens without a source');
    const bi = economy.backingIssues(db);
    ok(!bi || (Array.isArray(bi) ? bi.length === 0 : !bi.length), 'Token backing matches: ' + JSON.stringify(bi).slice(0, 200));
    ok(economy.sales(db).filter((s) => s.sku === 'giftcard:' + card.id).every((s) => ['delivered', 'failed', 'awaiting_delivery'].includes(s.status)), 'every Kinguin sale is delivered, failed or waiting');
    ok(kinguin.state(db).orders.filter((o) => o.status === 'delivered').every((o) => gs.state(db).deliveries.filter((d) => d.kinguinOrderId === o.id).length === 1), 'one delivery per delivered order');
    ok(!JSON.stringify(db).includes(process.env.KINGUIN_API_KEY) && !JSON.stringify(db).includes(process.env.KINGUIN_WEBHOOK_SECRET), 'no secret is ever stored');
  }

  // ---- 12. Production is READ-ONLY until KINGUIN_LIVE_ORDERS=true is set on the server.
  {
    process.env.KINGUIN_ENV = 'production';
    delete process.env.KINGUIN_LIVE_ORDERS;
    delete process.env.TOKENBLOX_SANDBOX;
    db.settings.kinguin.limitPerPlayer = 50; card.kinguin.limitPerProduct = 1000; card.kinguin.keyType = 'text';
    seen(U('usr_01'), 'US');
    const posts = () => fake.calls.filter((c) => c.startsWith('POST')).length;
    const postsBefore = posts(), createdBefore = fake.created.length;
    ok(/KINGUIN_LIVE_ORDERS=true/.test(kinguin.closedReason(db)), 'production without KINGUIN_LIVE_ORDERS=true: read-only');
    ok(!gs.visible(db).some((c) => c.id === card.id), 'not listed to players on the live site');
    ok(gs.buy(db, U('usr_01'), card.id, { requestKey: rk(), req: from('US') }).error, 'players on the live site cannot buy');
    let refused = null; try { await kinguin.call('POST', '/v2/order', { write: true, body: {} }); } catch (e) { refused = e; }
    ok(refused && refused.readOnly, 'the client refuses to send an order without KINGUIN_LIVE_ORDERS=true');
    refused = null; try { await kinguin.call('POST', '/v2/order/X/keys/return'); } catch (e) { refused = e; }
    ok(refused && refused.readOnly, 'and refuses any write without permission');
    eq(posts(), postsBefore, 'nothing but GET reached Kinguin');
    const r0 = await kinguin.call('GET', '/v2/products/P1roblox10');
    eq(r0.status, 200, 'reading products still works');
    // The owner's simulated test purchase: real data, simulated order and key, no Tokens.
    const ownerBal = balance('usr_09'), getsBefore = fake.calls.filter((c) => c === 'GET /esa/api/v2/products/P1roblox10').length;
    const sim = kinguin.simulatePurchase(db, owner, card.id);
    ok(sim.ok, 'simulated test purchase queued: ' + sim.error);
    ok(kinguin.simulatePurchase(db, U('usr_08'), card.id).error, 'only the owner can run one');
    await run();
    const so = ord(sim.order.id);
    eq(so.status, 'delivered', 'the simulated test purchase completed: ' + (so.history.slice(-1)[0] || {}).note);
    ok(so.simulated && so.testOnly && /^SIM-/.test(so.kinguinOrderId) && so.testKeyLast4, 'marked simulated, with a simulated order id and key');
    ok(fake.calls.filter((c) => c === 'GET /esa/api/v2/products/P1roblox10').length > getsBefore && fake.calls.includes('GET /esa/api/v1/balance'), 'the live price, stock and balance were read from Kinguin');
    eq(balance('usr_09'), ownerBal, 'no Tokens moved');
    ok(!gs.state(db).deliveries.some((d) => d.kinguinOrderId === so.id), 'nothing was delivered');
    eq(posts(), postsBefore, 'still nothing but GET reached Kinguin'); eq(fake.created.length, createdBefore, 'no real order exists');
    ok(kinguin.orderAction(db, owner, so.id, 'return', 'Test return').error, 'a simulated order cannot be returned');
    fake.products.P1roblox10.price = 9.9;
    const sim2 = kinguin.simulatePurchase(db, owner, card.id); await run();
    eq(ord(sim2.order.id).status, 'failed', 'a simulated purchase above the maximum cost fails like a real one');
    fake.products.P1roblox10.price = 8.5;
    // A site in sandbox money mode (dummy Tokens) runs the whole player workflow, simulated.
    process.env.TOKENBLOX_SANDBOX = '1';
    ok(!kinguin.closedReason(db), 'open on a sandbox site, with simulated orders');
    const before = balance('usr_01');
    const p = gs.buy(db, U('usr_01'), card.id, { requestKey: rk(), req: from('US') });
    ok(p.ok && p.order.simulated, 'player purchase marked simulated');
    await run();
    const po = ord(p.order.id);
    eq(po.status, 'delivered', 'delivered');
    const pd = gs.state(db).deliveries.find((d) => d.kinguinOrderId === po.id);
    gs.reveal(db, U('usr_01'), pd.id, { req: from('US') });
    ok(/^SIMULATED-/.test(gs.deliveriesFor(db, 'usr_01').find((d) => d.id === pd.id).code), 'the key is clearly a SIMULATED one');
    eq(balance('usr_01'), before - 1200, 'the dummy Tokens were spent through the normal workflow');
    eq(posts(), postsBefore, 'and still nothing but GET reached Kinguin');
    delete process.env.TOKENBLOX_SANDBOX;
    // Real orders: only KINGUIN_ENV=production plus KINGUIN_LIVE_ORDERS=true (exactly "true").
    for (const v of ['1', 'yes', 'on', 'TRUE ']) { process.env.KINGUIN_LIVE_ORDERS = v; eq(kinguin.realOrders(), v.trim().toLowerCase() === 'true', 'KINGUIN_LIVE_ORDERS=' + JSON.stringify(v)); }
    process.env.KINGUIN_LIVE_ORDERS = 'true';
    eq(kinguin.realOrders(db), true, 'real orders on');
    ok(!kinguin.closedReason(db) && gs.visible(db).some((c) => c.id === card.id), 'listed to players on the live site');
    process.env.KINGUIN_ENV = 'sandbox';
    eq(kinguin.realOrders(), false, 'never with the sandbox API');
    process.env.KINGUIN_ENV = 'production';
    const real = gs.buy(db, U('usr_01'), card.id, { requestKey: rk(), req: from('US') });
    ok(real.ok && !real.order.simulated, 'a real order on the live site');
    await run();
    eq(fake.created.filter((x) => x === real.order.id).length, 1, 'placed at Kinguin exactly once');
    await run({ nowMs: Date.now() + 2 * 60000 });
    eq(ord(real.order.id).status, 'delivered', 'a real order is delivered');
    ok(ord(real.order.id).costBookedAt && !ord(real.order.id).simulated, 'its cost is booked');
    process.env.TOKENBLOX_SANDBOX = '1';
    const createdNow = fake.created.length;
    const sb = gs.buy(db, U('usr_01'), card.id, { requestKey: rk(), req: from('US') });
    ok(sb.ok && sb.order.simulated, 'a site in sandbox money mode never places a real order, even with KINGUIN_LIVE_ORDERS=true');
    await run();
    eq(ord(sb.order.id).status, 'delivered', 'simulated and delivered'); eq(fake.created.length, createdNow, 'nothing ordered at Kinguin');
    delete process.env.TOKENBLOX_SANDBOX;
    // The Railway lock closes again before a queued real order is placed: it is refused, never simulated.
    const queued = gs.buy(db, U('usr_02'), card.id, { requestKey: rk(), req: from('US') });
    seen(U('usr_02'), 'US');
    const q2 = queued.ok ? queued : gs.buy(db, U('usr_02'), card.id, { requestKey: rk(), req: from('US') });
    const b2 = balance('usr_02') + 0;
    delete process.env.KINGUIN_LIVE_ORDERS;
    await run();
    eq(ord(q2.order.id).status, 'failed', 'KINGUIN_LIVE_ORDERS removed before a queued order was placed: refused, never turned simulated');
    eq(balance('usr_02'), b2 + 1200, 'and its Tokens came back');
    ok(!kinguin.realOrders(db) && kinguin.closedReason(db), 'read-only again');
    process.env.KINGUIN_ENV = 'sandbox'; process.env.TOKENBLOX_SANDBOX = '1';
  }

  // ---- 12. Over HTTP on the real server (preview data, sandbox site): owner page, search, add,
  // a player's purchase delivered by the background job, the reveal, and the webhook secret.
  {
    const { sandbox, startServer, client, randomPort } = require('./perf/harness');
    const box = sandbox('tbx-kinguin-http-');
    const seeded = require(path.join(__dirname, '..', 'preview', 'seed.js'))(box.dir);
    fs.writeFileSync(box.dbFile, JSON.stringify(seeded.db));
    const sp = randomPort(); // below the system's ephemeral range (32768+), like every other test
    const child = await startServer(box.dir, sp, { TOKENBLOX_SANDBOX: '1', TESTPAY_WEBHOOK_SECRET: process.env.TESTPAY_WEBHOOK_SECRET, KINGUIN_API_KEY: process.env.KINGUIN_API_KEY, KINGUIN_WEBHOOK_SECRET: process.env.KINGUIN_WEBHOOK_SECRET, KINGUIN_API_BASE: process.env.KINGUIN_API_BASE, ECB_RATES_URL: process.env.ECB_RATES_URL, PAYOUT_TICK_MS: '1000', PF_TEST_NO_COOLDOWNS: '1' });
    const req = client(sp);
    const S = seeded.sessions;
    const msg = (r) => decodeURIComponent((r.location.split('msg=')[1] || '').split('&')[0]);
    try {
      const hook = (headers, body) => new Promise((resolve) => { const b = Buffer.from(body); const q = http.request({ host: '127.0.0.1', port: sp, method: 'POST', path: '/api/kinguin/webhook', headers: { 'content-type': 'application/json', 'content-length': b.length, ...headers } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); }); q.end(b); });
      eq(await hook({ 'x-event-name': 'order.status', 'x-event-secret': 'nope' }, '{}'), 401, 'HTTP: a webhook with the wrong secret is refused');
      eq(await hook({ 'x-event-name': 'order.status', 'x-event-secret': process.env.KINGUIN_WEBHOOK_SECRET }, JSON.stringify({ orderId: 'X', orderExternalId: 'kgo_0000000000000000', status: 'completed', updatedAt: '2026-10-10T00:00:00+00:00' })), 204, 'HTTP: a webhook with the right secret gets 204 (no origin check, JSON body)');
      const notOwner = await req('GET', '/admin/gift-store/kinguin', S.mod);
      ok(notOwner.status === 403 || notOwner.status === 303 || /Owner only|not allowed|permission/i.test(notOwner.body), 'HTTP: staff who are not the owner cannot open the Kinguin page (' + notOwner.status + ')');
      let page = await req('GET', '/admin/gift-store/kinguin?q=roblox', S.admin);
      eq(page.status, 200, 'HTTP: the owner opens the Kinguin page');
      ok(page.body.includes('Roblox Gift Card 10 USD') && page.body.includes('/admin/gift-store/kinguin?add=P1roblox10'), 'HTTP: search results from Kinguin with Add');
      ok(!page.body.includes(process.env.KINGUIN_API_KEY) && !page.body.includes(process.env.KINGUIN_WEBHOOK_SECRET), 'HTTP: no secret on the page');
      ok(/1 EUR = 1\.1206 USD|SANDBOX/.test(page.body), 'HTTP: status tiles');
      eq(msg(await req('POST', '/admin/gift-store/kinguin/settings', S.admin, { enabled: '1', feePercent: '0', feeFixed: '0', maxRateAgeDays: '5', limitPerPlayer: '3' })), 'Kinguin settings saved.', 'HTTP: settings saved');
      // The rate is loaded by the job (every second here); wait for it before adding.
      for (let i = 0; i < 40 && !/1 EUR = 1\.1206 USD/.test((await req('GET', '/admin/gift-store/kinguin', S.admin)).body); i++) await new Promise((r) => setTimeout(r, 250));
      const add = await req('POST', '/admin/gift-store/kinguin/products/P1roblox10', S.admin, { brand: 'Roblox', name: 'Roblox $10 HTTP', category: 'gaming', where: 'GLOBAL', color: '#2b2d31', priceTokens: '12', maxCostEur: '9', limitPerProduct: '10', keyType: 'text', confirmRegion: '1' });
      ok(/is in the store/.test(msg(add)), 'HTTP: product added: ' + msg(add));
      const store = await req('GET', '/gift-cards', S.player);
      const cardId = (store.body.match(/\/gift-cards\/(gcd_[a-f0-9]{16})\/buy"[^>]*data-confirm="[^"]*Our supplier sends the code/) || [])[1];
      ok(cardId, 'HTTP: the player sees the Kinguin card with the supplier note');
      const bought = await req('POST', '/gift-cards/' + cardId + '/buy', S.player, { requestKey: 'http_rk_1' });
      ok(/Order placed/.test(msg(bought)), 'HTTP: purchase placed: ' + msg(bought));
      ok((await req('GET', '/gift-cards/mine', S.player)).body.includes('Pending · our supplier is sending your code'), 'HTTP: Pending in My gift cards');
      // Kinguin's order.status webhook makes the job look at the order at once.
      let ids = null;
      for (let i = 0; i < 40 && !ids; i++) { const a = (await req('GET', '/admin/gift-store/kinguin', S.admin)).body; const m = a.match(/(kgo_[a-f0-9]{16}) · Kinguin (K\d+)/); if (m && a.includes('Placed · waiting for the key')) ids = m; else await new Promise((r) => setTimeout(r, 250)); }
      ok(ids, 'HTTP: the background job placed the order at Kinguin');
      eq(await hook({ 'x-event-name': 'order.status', 'x-event-secret': process.env.KINGUIN_WEBHOOK_SECRET }, JSON.stringify({ orderId: ids[2], orderExternalId: ids[1], status: 'completed', updatedAt: new Date().toISOString() })), 204, 'HTTP: Kinguin says the order is completed');
      let mine = '';
      const kgRow = (html) => (html.match(/<article class="gc-mine-row">(?:(?!<\/article>)[\s\S])*?Roblox \$10 HTTP[\s\S]*?<\/article>/) || [''])[0];
      for (let i = 0; i < 60; i++) { mine = kgRow((await req('GET', '/gift-cards/mine', S.player)).body); if (/\/gift-cards\/mine\/gcp_[a-f0-9]{16}\/reveal/.test(mine)) break; await new Promise((r) => setTimeout(r, 250)); }
      const did = (mine.match(/\/gift-cards\/mine\/(gcp_[a-f0-9]{16})\/reveal/) || [])[1];
      ok(did, 'HTTP: delivered by the background job');
      const rv = await req('POST', '/gift-cards/mine/' + did + '/reveal', S.player, {});
      ok(/ROBLOX-K\d+-XXXX-YYYY/.test((await req('GET', '/gift-cards/mine', S.player)).body), 'HTTP: the code is shown after the reveal (' + rv.status + ' ' + msg(rv) + ')');
      ok((await req('GET', '/gift-cards/mine', S.rival)).body.indexOf('ROBLOX-K') === -1, 'HTTP: never shown to another player');
      page = await req('GET', '/admin/gift-store/kinguin', S.admin);
      ok(page.body.includes('Delivered') && page.body.includes('margin'), 'HTTP: the owner sees the delivered order with its cost and margin');
      ok((await req('GET', '/admin/gift-store', S.admin)).body.includes('Edit (Kinguin)'), 'HTTP: Kinguin cards in the gift card store admin point to the Kinguin page');
      const chk = await req('GET', '/admin/gift-store/kinguin?check=1', S.admin);
      ok(/Connection check/.test(chk.body) && /€100\.00 on the Kinguin balance/.test(chk.body), 'HTTP: the owner\'s read-only connection check');
      ok(chk.body.includes('order.status') && chk.body.includes('Webhooks received'), 'HTTP: the webhook log');
      eq(await hook({ 'x-event-name': 'order.complete', 'x-event-secret': process.env.KINGUIN_WEBHOOK_SECRET }, JSON.stringify({ orderId: ids[2], orderExternalId: ids[1], updatedAt: new Date().toISOString() })), 204, 'HTTP: order.complete gets 204');
      eq(await hook({ 'x-event-name': 'order.refund', 'x-event-secret': process.env.KINGUIN_WEBHOOK_SECRET }, '{}'), 204, 'HTTP: an unused event with the right secret gets 204');
      const top = await req('POST', '/admin/gift-store/kinguin/topup', S.admin, { amountUsd: '10', source: 'owner', reference: 'HTTP-1', code: '000000' });
      ok(/two-step|not right/i.test(msg(top)), 'HTTP: a top-up needs the owner\'s two-step code: ' + msg(top));
      eq((await req('POST', '/admin/gift-store/kinguin/live', S.admin, {})).status, 404, 'HTTP: there is no in-app switch for real orders');
    } finally {
      child.kill('SIGKILL');
      box.cleanup();
    }
  }

  // ---- 13. The production path over HTTP: KINGUIN_ENV=production + KINGUIN_LIVE_ORDERS=true on a
  // site that is NOT in sandbox mode (real Tokens), against the fake Kinguin. Then a server started
  // with NODE_ENV=production answers Kinguin's three webhooks with 204.
  {
    const { sandbox, startServer, client, randomPort } = require('./perf/harness');
    const box = sandbox('tbx-kinguin-live-');
    const seeded = require(path.join(__dirname, '..', 'preview', 'seed.js'))(box.dir);
    fs.writeFileSync(box.dbFile, JSON.stringify(seeded.db));
    const sp = randomPort(); // below the system's ephemeral range (32768+), like every other test
    const posts = () => fake.calls.filter((c) => c === 'POST /esa/api/v2/order').length;
    const createdBefore = fake.created.length, postsBefore = posts();
    const child = await startServer(box.dir, sp, { KINGUIN_ENV: 'production', KINGUIN_LIVE_ORDERS: 'true', KINGUIN_API_KEY: process.env.KINGUIN_API_KEY, KINGUIN_WEBHOOK_SECRET: process.env.KINGUIN_WEBHOOK_SECRET, KINGUIN_API_BASE: process.env.KINGUIN_API_BASE, ECB_RATES_URL: process.env.ECB_RATES_URL, PAYOUT_TICK_MS: '1000', PF_TEST_NO_COOLDOWNS: '1' });
    const req = client(sp);
    const S = seeded.sessions;
    const msg = (r) => decodeURIComponent((r.location.split('msg=')[1] || '').split('&')[0]);
    const hook = (port, headers, body) => new Promise((resolve) => { const b = Buffer.from(body); const q = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/api/kinguin/webhook', headers: { 'content-type': 'application/json', 'content-length': b.length, ...headers } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); }); q.end(b); });
    const H = (name) => ({ 'x-event-name': name, 'x-event-secret': process.env.KINGUIN_WEBHOOK_SECRET });
    const dbNow = () => JSON.parse(fs.readFileSync(box.dbFile, 'utf8'));
    try {
      let page = (await req('GET', '/admin/gift-store/kinguin', S.admin)).body;
      ok(page.includes('PRODUCTION · REAL ORDERS ON') && page.includes('Real Kinguin orders are ON') && !page.includes('SANDBOX'), 'LIVE HTTP: the owner page shows production with real orders on, no sandbox');
      await req('POST', '/admin/gift-store/kinguin/settings', S.admin, { enabled: '1', feePercent: '0', feeFixed: '0', maxRateAgeDays: '5', limitPerPlayer: '3' });
      for (let i = 0; i < 40 && !/1 EUR = 1\.1206 USD/.test((await req('GET', '/admin/gift-store/kinguin', S.admin)).body); i++) await new Promise((r) => setTimeout(r, 250));
      page = (await req('GET', '/admin/gift-store/kinguin?q=roblox', S.admin)).body;
      ok(page.includes('Roblox Gift Card 10 USD') && page.includes('€8.50'), 'LIVE HTTP: product retrieval with Kinguin\'s price');
      ok(/40 text · 40 total/.test(page), 'LIVE HTTP: Kinguin\'s stock');
      const add = await req('POST', '/admin/gift-store/kinguin/products/P1roblox10', S.admin, { brand: 'Roblox', name: 'Roblox $10 LIVE', category: 'gaming', where: 'GLOBAL', color: '#2b2d31', priceTokens: '12', maxCostEur: '9', limitPerProduct: '10', keyType: 'text', confirmRegion: '1' });
      ok(/is in the store/.test(msg(add)), 'LIVE HTTP: product added: ' + msg(add));
      const store = (await req('GET', '/gift-cards', S.player)).body;
      const cardId = (store.match(/\/gift-cards\/(gcd_[a-f0-9]{16})\/buy"[^>]*data-confirm="[^"]*Our supplier sends the code/) || [])[1];
      ok(cardId, 'LIVE HTTP: players on the live (non-sandbox) site see the Kinguin card');
      const before = dbNow();
      const bought = await req('POST', '/gift-cards/' + cardId + '/buy', S.player, { requestKey: 'live_rk_1' });
      ok(/Order placed/.test(msg(bought)), 'LIVE HTTP: purchase accepted: ' + msg(bought));
      const again = await req('POST', '/gift-cards/' + cardId + '/buy', S.player, { requestKey: 'live_rk_1' });
      ok(/Order placed/.test(msg(again)), 'LIVE HTTP: a repeated click returns the same order');
      let order = null;
      for (let i = 0; i < 60; i++) { order = (dbNow().kinguin?.orders || []).find((o) => o.requestKey === 'live_rk_1'); if (order && order.status === 'processing') break; await new Promise((r) => setTimeout(r, 250)); }
      ok(order && order.status === 'processing' && !order.simulated && order.mode === 'production', 'LIVE HTTP: a REAL (not simulated) order was placed automatically: ' + (order && order.status));
      eq(fake.created.length - createdBefore, 1, 'LIVE HTTP: exactly one order reached Kinguin');
      eq((dbNow().kinguin.orders || []).filter((o) => o.requestKey === 'live_rk_1').length, 1, 'LIVE HTTP: one order for the repeated click');
      const ledgerFor = (d, uid) => d.ledger.filter((e) => e.userId === uid).reduce((t, e) => t + e.amountCents, 0);
      eq(ledgerFor(before, order.userId) - ledgerFor(dbNow(), order.userId), 1200, 'LIVE HTTP: 12 Tokens deducted once');
      eq(await hook(sp, H('order.status'), JSON.stringify({ orderId: order.kinguinOrderId, orderExternalId: order.id, status: 'completed', updatedAt: new Date().toISOString() })), 204, 'LIVE HTTP: order.status → 204');
      eq(await hook(sp, H('order.complete'), JSON.stringify({ orderId: order.kinguinOrderId, orderExternalId: order.id, updatedAt: new Date().toISOString() })), 204, 'LIVE HTTP: order.complete → 204');
      eq(await hook(sp, H('product.update'), JSON.stringify({ kinguinId: 1000, productId: 'P1roblox10', qty: 39, textQty: 39, cheapestOfferId: ['x'], updatedAt: new Date().toISOString() })), 204, 'LIVE HTTP: product.update → 204');
      let after = null;
      for (let i = 0; i < 60; i++) { after = dbNow(); const o = after.kinguin.orders.find((x) => x.id === order.id); if (o.status === 'delivered') break; await new Promise((r) => setTimeout(r, 250)); }
      const o2 = after.kinguin.orders.find((x) => x.id === order.id);
      eq(o2.status, 'delivered', 'LIVE HTTP: the key was retrieved and delivered');
      const delivery = after.giftShop.deliveries.find((d) => d.kinguinOrderId === order.id);
      ok(delivery && delivery.keyEnc && !JSON.stringify(after).includes('ROBLOX-' + o2.kinguinOrderId), 'LIVE HTTP: the key is stored encrypted only');
      ok(after.finance.journal.filter((e) => e.idemKey === 'kinguin:' + order.id + ':cost').length === 1, 'LIVE HTTP: the supplier cost is booked once in the finance journal');
      ok(after.finance.journal.some((e) => e.kind !== 'kinguin_supplier_cost' && e.lines.some((l) => l.account === 'deferred:sale:' + order.saleId)), 'LIVE HTTP: the sale went through deferred revenue');
      eq(after.finance.journal.reduce((t, e) => t + e.lines.filter((l) => l.account === 'deferred:sale:' + order.saleId).reduce((a, l) => a + l.amount, 0), 0), 0, 'LIVE HTTP: and was earned on delivery (nothing left deferred)');
      const mine = (await req('GET', '/gift-cards/mine', S.player)).body;
      ok(mine.includes('/gift-cards/mine/' + delivery.id + '/reveal'), 'LIVE HTTP: in My gift cards');
      await req('POST', '/gift-cards/mine/' + delivery.id + '/reveal', S.player, {});
      ok((await req('GET', '/gift-cards/mine', S.player)).body.includes('ROBLOX-' + o2.kinguinOrderId + '-XXXX-YYYY'), 'LIVE HTTP: the buyer sees the code after the reveal');
      ok(!(await req('GET', '/gift-cards/mine', S.rival)).body.includes('ROBLOX-' + o2.kinguinOrderId), 'LIVE HTTP: nobody else does');
      eq(posts(), postsBefore + 1, 'LIVE HTTP: still exactly one Kinguin order after the webhooks');
    } finally { child.kill('SIGKILL'); box.cleanup(); }

    // NODE_ENV=production: the real gateway is used (test overrides ignored), so no API key is given
    // here and nothing is sent to Kinguin; the webhook endpoint itself must answer 204.
    const box2 = sandbox('tbx-kinguin-prod-');
    fs.writeFileSync(box2.dbFile, JSON.stringify(require(path.join(__dirname, '..', 'preview', 'seed.js'))(box2.dir).db));
    let pp = randomPort(); while (pp === sp) pp = randomPort();
    const prod = await startServer(box2.dir, pp, { NODE_ENV: 'production', KINGUIN_ENV: 'production', KINGUIN_LIVE_ORDERS: 'true', KINGUIN_WEBHOOK_SECRET: process.env.KINGUIN_WEBHOOK_SECRET });
    try {
      const ext = 'kgo_' + '0'.repeat(16);
      eq(await hook(pp, H('product.update'), JSON.stringify({ kinguinId: 1, productId: 'P1roblox10', qty: 3, textQty: 2, updatedAt: '2026-10-11T00:00:00+00:00' })), 204, 'NODE_ENV=production: product.update → 204');
      eq(await hook(pp, H('order.status'), JSON.stringify({ orderId: 'PHS1', orderExternalId: ext, status: 'completed', updatedAt: '2026-10-11T00:00:00+00:00' })), 204, 'NODE_ENV=production: order.status → 204');
      eq(await hook(pp, H('order.complete'), JSON.stringify({ orderId: 'PHS1', orderExternalId: ext, updatedAt: '2026-10-11T00:00:00+00:00' })), 204, 'NODE_ENV=production: order.complete → 204');
      eq(await hook(pp, H('order.status'), JSON.stringify({ orderId: 'PHS1', orderExternalId: ext, status: 'completed', updatedAt: '2026-10-11T00:00:00+00:00' })), 204, 'NODE_ENV=production: a repeated delivery → 204');
      eq(await hook(pp, { 'x-event-name': 'order.status', 'x-event-secret': 'wrong-secret-wrong-secret-0000' }, '{}'), 401, 'NODE_ENV=production: a wrong secret → 401');
      eq(await hook(pp, { 'x-event-name': 'order.status', 'x-event-secret': process.env.KINGUIN_WEBHOOK_SECRET, origin: 'https://evil.example' }, '{"orderId":"x"}'), 204, 'NODE_ENV=production: no origin check on the webhook (server-to-server)');
    } finally { prod.kill('SIGKILL'); box2.cleanup(); }
  }

  console.log('Kinguin smoke ok: ' + checks + ' checks (fake Kinguin and ECB on 127.0.0.1; no real purchases)');
  server.close();
  fs.rmSync(TMP, { recursive: true, force: true });
})().catch((e) => { console.error(e); server.close(); fs.rmSync(TMP, { recursive: true, force: true }); process.exit(1); });
