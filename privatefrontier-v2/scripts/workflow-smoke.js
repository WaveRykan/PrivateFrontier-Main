'use strict';
// End-to-end money workflows over HTTP, on the real server.js in sandbox money mode
// (TOKENBLOX_SANDBOX=1 + the test provider; see lib/sandbox.js). Every payment, settlement,
// refund, chargeback and payout answer is a signed provider event through the real webhook
// handler. Nothing here edits balances: the only direct data edit is moving a winnings hold's
// release date into the past while the server is stopped (standing in for 3 days passing).
//
// Workflows:
//   failed payment · insufficient reserves (Tokens wait, cash closed) · owner deposit ·
//   instant Tokens · duplicate webhooks · purchase → cash match → win → Real Money → hold →
//   withdrawal → payout · the owner's example (5 backed Tokens + $5 Real Money → $9 + $1 fee) ·
//   purchase → VIP → tip (VIP only, no duplicates) · purchase → shop → revenue → analytics ·
//   paid gift card → redeem → match → cancel/refund · owner funding → staff budget → grant ·
//   chargeback after spending → exposure, hold and alert · concurrent joins, payments and
//   withdrawals · crash (SIGKILL) and restart.
// Tournament prize funding and PostgreSQL recovery are covered by economy-smoke.js and
// finance-pg-smoke.js. The real data/db.json is never touched.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');

const APP = path.join(__dirname, '..');
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-workflow-'));
const PORT = 4800 + Math.floor(Math.random() * 900);
const LEDGER_SECRET = 'workflow-smoke-ledger-secret-' + Date.now();
const TESTPAY_SECRET = 'workflow-smoke-testpay-' + crypto.randomBytes(8).toString('hex');
process.env.LEDGER_SECRET = LEDGER_SECRET;
process.env.TESTPAY_WEBHOOK_SECRET = TESTPAY_SECRET;
let child = null;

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
assert.ok(dbFile.startsWith(SANDBOX + path.sep), 'the workflow test must only write inside its sandbox');

// ---------------------------------------------------------------- data
const DAY = 86400000;
const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();
const db = store.defaultDb();
function person(n, username, extra = {}) {
  return {
    id: 'usr_00000000000000' + String(n).padStart(2, '0'), username, displayName: username, discordId: '91000000000000' + String(n).padStart(4, '0'),
    discordUsername: username.toLowerCase(), platformPreference: 'both', mainRegion: 'EU', acceptableRegions: ['EU'], accountStanding: 'good',
    connections: { roblox: { connected: true, userId: String(77000 + n), username: username + 'RBX', connectedAt: iso(30 * DAY) } },
    onboarding: { completedAt: iso(30 * DAY), platform: 'pc', region: 'EU' }, createdAt: iso(40 * DAY), ...extra
  };
}
const U = {
  owner: person(1, 'Boss', { isAdmin: true, staffRole: 'owner' }),
  mod: person(2, 'Helper', { isAdmin: true, staffRole: 'mod' }),
  alpha: person(11, 'Alpha'), bravo: person(12, 'Bravo'), charlie: person(13, 'Charlie'), delta: person(14, 'Delta'),
  // New players with 0 Tokens and $0: they can still play free matches.
  echo: person(15, 'Echo'), foxtrot: person(16, 'Foxtrot')
};
db.users.push(...Object.values(U));
store.normalizeDb(db);
for (const k of Object.keys(U)) U[k] = db.users.find((u) => u.id === U[k].id);
db.settings.resultDelaySeconds = 1; // results unlock 1 s after the start (0 means the default)
db.settings.finance = { ...(db.settings.finance || {}), packages: [
  { id: 'pkg_5', priceCents: 729, tokens: 500, bonusTokens: 0, active: true },
  { id: 'pkg_20', priceCents: 2000, tokens: 2000, bonusTokens: 0, active: true },
  { id: 'pkg_50', priceCents: 5000, tokens: 5000, bonusTokens: 0, active: true }
] };
const { createSession } = lib('auth.js');
const sessions = {};
for (const [k, u] of Object.entries(U)) sessions[k] = createSession(db, u.id, { ip: '127.0.0.1', userAgent: 'workflow-smoke' });
fs.writeFileSync(dbFile, JSON.stringify(db, null, 2));

// ---------------------------------------------------------------- server
function boot() {
  child = spawn(process.execPath, ['server.js'], {
    cwd: SANDBOX, stdio: ['ignore', 'ignore', 'pipe'],
    env: { PATH: process.env.PATH, NODE_ENV: 'development', PORT: String(PORT), LEDGER_SECRET, PF_QUIET_SECURITY_LOG: '1', PF_TEST_NO_COOLDOWNS: '1', TOKENBLOX_SANDBOX: '1', TESTPAY_WEBHOOK_SECRET: TESTPAY_SECRET, PAYOUT_TICK_MS: '1000', PUBLIC_URL: 'http://127.0.0.1:' + PORT, ...(process.env.PF_APPSTORE_SHADOW ? { PF_APPSTORE_SHADOW: process.env.PF_APPSTORE_SHADOW, PF_APPSTORE_SHADOW_REPORT: process.env.PF_APPSTORE_SHADOW_REPORT || '' } : {}) }
  });
  child.stderr.on('data', (d) => { const t = String(d); if (/Error|TypeError|ReferenceError/.test(t) && !/^\{"security"/.test(t)) serverErrors.push(t.slice(0, 600)); });
  return waitFor(async () => (await request('GET', '/login')).status === 200, 20000, 'server start');
}
async function stop(signal = 'SIGTERM') {
  if (!child) return;
  const c = child; child = null;
  await new Promise((r) => { c.once('exit', r); c.kill(signal); });
}
const serverErrors = [];

function request(method, pathname, { who = null, form = null, raw = null, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const body = form ? new URLSearchParams(form).toString() : raw;
    const req = http.request({ host: '127.0.0.1', port: PORT, method, path: pathname, headers: {
      ...(who ? { cookie: 'pf_session=' + sessions[who] } : {}),
      ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
      ...(body ? { 'content-length': Buffer.byteLength(body) } : {}), ...headers } }, (res) => {
      let data = ''; res.setEncoding('utf8'); res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location || '', body: data }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}
const post = (who, p, form = {}) => request('POST', p, { who, form });
const get = (who, p) => request('GET', p, { who });
const msgOf = (r) => { try { return decodeURIComponent(new URL(r.location, 'http://x').searchParams.get('msg') || ''); } catch { return ''; } };
async function waitFor(fn, ms, what) {
  const end = Date.now() + ms;
  while (Date.now() < end) { try { if (await fn()) return; } catch {} await new Promise((r) => setTimeout(r, 150)); }
  throw new Error('timed out waiting for ' + what);
}
const live = () => JSON.parse(fs.readFileSync(dbFile, 'utf8'));
const journal = lib('journal.js'), finance = lib('finance.js'), cash = lib('cash.js'), economy = lib('economy.js'), security = lib('security.js');
const pools = (d, k) => finance.poolBalances(d, U[k].id);
const bal = (d, account) => journal.balance(d, account);
const cashOf = (d, k) => cash.cashBalances(d, U[k].id);
const order = (d, id) => d.finance.orders.find((o) => o.id === id);

// The owner's two-step code (the test reads the secret from the setup page, like a phone app).
// A confirmed code keeps the session open for 30 minutes; a new code needs a new 30 s step.
let mfaSecret = null, mfaStep = 0, mfaAt = 0;
async function ownerCode() {
  if (Date.now() - mfaAt < 8 * 60000) return;
  const mfa = lib('mfa.js');
  await waitFor(() => mfa.stepAt() > mfaStep, 35000, 'a new two-step code');
  mfaStep = mfa.stepAt();
  const r = await post('owner', '/admin/finance/mfa/verify', { code: mfa.codeAt(mfaSecret, mfaStep) });
  assert.match(msgOf(r), /Code confirmed/, 'two-step code: ' + msgOf(r));
  mfaAt = Date.now();
}

async function buy(who, pkg, kind = 'tokens') {
  const r = await post(who, '/wallet/buy', { packageId: pkg, kind, provider: 'testpay', acceptTerms: '1' });
  assert.equal(r.status, 303, 'buy ' + pkg + ': ' + r.body.slice(0, 200));
  const id = (r.location.match(/ord_[a-f0-9]{16}/) || [])[0];
  assert.ok(id, 'buy goes to the order page: ' + r.location + ' ' + msgOf(r));
  return id;
}
async function pay(who, id, action = 'pay') {
  const r = await post(who, '/wallet/orders/' + id + '/sandbox', { action });
  assert.equal(r.status, 303);
  return msgOf(r);
}
async function providerAction(id, action, extra = {}) {
  const r = await post('owner', '/admin/finance/sandbox/order', { orderId: id, action, ...extra });
  return msgOf(r);
}
async function playCashMatch(creator, joiner, dollars, winner, { creatorSource = 'tokens', joinerSource = 'tokens' } = {}) {
  const c = await post(creator, '/matches/create', { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: '5', cashEntryDollars: String(dollars), stakeSource: creatorSource, acceptCashTerms: '1', platformPreference: 'both', visibility: 'public', spectatorVisible: '1' });
  const id = (c.location.match(/mat_[a-f0-9]+/) || [])[0];
  assert.ok(id, 'cash match created: ' + c.status + ' ' + (c.body.match(/class="error"[^>]*>([^<]+)/) || [])[1]);
  const j = await post(joiner, '/matches/' + id + '/join', { stakeSource: joinerSource, acceptCashTerms: '1' });
  assert.match(msgOf(j), /Joined/, 'join: ' + msgOf(j));
  const notes = [];
  for (const who of [creator, joiner]) notes.push(msgOf(await post(who, '/matches/' + id + '/ready', {})));
  await new Promise((r) => setTimeout(r, 1100));
  for (const who of [creator, joiner]) notes.push(msgOf(await post(who, '/matches/' + id + '/report', { winnerId: U[winner].id })));
  const m = live().matches.find((x) => x.id === id);
  assert.equal(m.status, 'settled', 'match settled: ' + notes.join(' | '));
  return m;
}

// ---------------------------------------------------------------- workflows
const passed = [];
async function step(name, fn) {
  try { await fn(); passed.push(name); } catch (e) { console.error('Workflow failed: ' + name); throw e; }
}

(async () => {
  await boot();

  await step('owner turns on two-step codes', async () => {
    const r = await post('owner', '/admin/finance/mfa/start', {});
    mfaSecret = (r.body.match(/class="fin-secret"><code>([A-Z2-7 ]+)<\/code>/) || [])[1]?.replace(/ /g, '');
    assert.ok(mfaSecret, 'setup page shows the key');
    const mfa = lib('mfa.js');
    mfaStep = mfa.stepAt();
    const c = await post('owner', '/admin/finance/mfa/confirm', { code: mfa.codeAt(mfaSecret, mfaStep) });
    assert.equal(c.status, 200);
    assert.match(c.body, /Two-step codes are on/);
    mfaAt = Date.now();
  });

  await step('the page shows the sandbox banner', async () => {
    const w = await get('alpha', '/wallet');
    assert.match(w.body, /class="sandbox-banner"/);
    assert.match(w.body, /Test money only/);
  });

  await step('failed payment: declined, no Tokens', async () => {
    const id = await buy('alpha', 'pkg_5');
    assert.match(await pay('alpha', id, 'fail'), /declined/);
    const d = live();
    assert.equal(order(d, id).status, 'failed');
    assert.deepEqual([pools(d, 'alpha').funded, pools(d, 'alpha').funded_pending], [0, 0]);
    assert.match(await pay('alpha', id), /not waiting/, 'a failed order cannot be paid later');
  });

  let alphaFirst;
  await step('insufficient reserves: bought Tokens wait for the payment, cash stays closed', async () => {
    alphaFirst = await buy('alpha', 'pkg_20');
    assert.match(await pay('alpha', alphaFirst), /confirmed/);
    const d = live();
    assert.equal(order(d, alphaFirst).instant, false, 'no business money yet: not instant');
    assert.equal(pools(d, 'alpha').funded_pending, 2000);
    assert.equal(finance.spendable(d, U.alpha.id), 0, 'clearing Tokens are not spendable');
    const c = await post('alpha', '/matches/create', { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: '5', cashEntryDollars: '5', acceptCashTerms: '1', platformPreference: 'both', visibility: 'public' });
    assert.equal(c.status, 400);
    assert.match(c.body, /Real Money is temporarily unavailable|Real money is not available/); assert.doesNotMatch(c.body, /reserves/);
  });

  let capitalId;
  await step('owner pays business money in through the provider', async () => {
    await ownerCode();
    const r = await post('owner', '/admin/finance/capital', { amount: '500' });
    capitalId = (r.location.match(/ord_[a-f0-9]{16}/) || [])[0];
    assert.ok(capitalId, 'capital order: ' + msgOf(r));
    assert.match(await pay('owner', capitalId), /confirmed/);
    assert.match(await providerAction(capitalId, 'settle'), /applied/);
    assert.match(await providerAction(alphaFirst, 'settle', { feeDollars: '0.88' }), /applied/);
    const d = live();
    assert.equal(bal(d, 'equity:owner_capital'), -50000);
    assert.equal(pools(d, 'alpha').funded, 2000, 'the settled purchase cleared');
    assert.equal(pools(d, 'alpha').funded_pending, 0);
    assert.equal(bal(d, 'expense:provider_fees'), 88, 'the provider fee is a TokenBlox cost');
    assert.equal(bal(d, 'player:' + U.alpha.id + ':token_backing'), -2000, 'still $20 owed to Alpha');
    assert.ok(economy.position(d).healthy, 'reserves healthy');
  });

  let bravoOrder, charlieOrder;
  await step('instant Tokens once reserves cover them; duplicate webhooks do nothing', async () => {
    bravoOrder = await buy('bravo', 'pkg_50');
    await pay('bravo', bravoOrder);
    let d = live();
    assert.equal(order(d, bravoOrder).instant, true);
    assert.equal(pools(d, 'bravo').funded, 5000, 'usable at once');
    // The same signed provider event delivered twice (provider retry).
    const raw = JSON.stringify({ id: 'evt_dup_' + bravoOrder, type: 'settled', orderId: bravoOrder, amountCents: 5000, currency: 'USD' });
    const t = Math.floor(Date.now() / 1000);
    const sig = crypto.createHmac('sha256', TESTPAY_SECRET).update(t + '.' + raw).digest('hex');
    const send = () => request('POST', '/api/payments/webhook/testpay', { raw, headers: { 'content-type': 'application/json', 'x-testpay-signature': 't=' + t + ',v1=' + sig } });
    const [a, b] = await Promise.all([send(), send()]);
    assert.deepEqual([a.status, b.status], [200, 200]);
    assert.ok([a.body, b.body].some((x) => /Already processed/.test(x)), 'the second copy is recognised');
    const forged = await request('POST', '/api/payments/webhook/testpay', { raw: raw.replace('5000', '9000'), headers: { 'content-type': 'application/json', 'x-testpay-signature': 't=' + t + ',v1=' + sig } });
    assert.equal(forged.status, 401, 'a changed body fails the signature');
    d = live();
    assert.equal(journal.journal(d).filter((e) => e.kind === 'payment_settled' && e.refs?.orderId === bravoOrder).length, 1);
    await buy('alpha', 'pkg_50').then((id) => pay('alpha', id));
    charlieOrder = await buy('charlie', 'pkg_20');
    // Paying the same order twice at once: one capture only.
    const twice = await Promise.all([pay('charlie', charlieOrder), pay('charlie', charlieOrder)]);
    assert.equal(twice.filter((m) => /confirmed/.test(m)).length, 1, 'one of two concurrent payments: ' + twice.join(' | '));
    d = live();
    assert.equal(pools(d, 'alpha').funded, 7000);
    assert.equal(pools(d, 'charlie').funded, 2000);
  });

  await step('purchase → cash match → win → Real Money on hold (concurrent joins: one wins)', async () => {
    const c = await post('alpha', '/matches/create', { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: '5', cashEntryDollars: '20', stakeSource: 'tokens', acceptCashTerms: '1', platformPreference: 'both', visibility: 'public', spectatorVisible: '1' });
    const id = (c.location.match(/mat_[a-f0-9]+/) || [])[0];
    assert.ok(id, 'created');
    const joins = await Promise.all([post('bravo', '/matches/' + id + '/join', { stakeSource: 'tokens', acceptCashTerms: '1' }), post('charlie', '/matches/' + id + '/join', { stakeSource: 'tokens', acceptCashTerms: '1' })]);
    assert.equal(joins.filter((r) => /Joined/.test(msgOf(r))).length, 1, 'exactly one joiner: ' + joins.map(msgOf).join(' | '));
    let d = live();
    const m0 = d.matches.find((x) => x.id === id);
    const joiner = m0.joinerId === U.bravo.id ? 'bravo' : 'charlie', other = joiner === 'bravo' ? 'charlie' : 'bravo';
    assert.equal(cashOf(d, other).locked || 0, 0);
    assert.equal(pools(d, other).funded, other === 'bravo' ? 5000 : 2000, 'the player who lost the race paid nothing');
    const notes = [];
    for (const who of ['alpha', joiner]) notes.push(msgOf(await post(who, '/matches/' + id + '/ready', {})));
    await new Promise((r) => setTimeout(r, 1100));
    for (const who of ['alpha', joiner]) notes.push(msgOf(await post(who, '/matches/' + id + '/report', { winnerId: U.alpha.id })));
    d = live();
    const m = d.matches.find((x) => x.id === id);
    assert.equal(m.status, 'settled', notes.join(' | '));
    assert.equal(cashOf(d, 'alpha').hold, 3600, '$40 escrow → $36 to the winner (10% fee), held');
    assert.equal(m.cashFeeCents, 400);
    assert.equal(pools(d, 'alpha').funded, 5000, 'the stake left the Token wallet');
    if (joiner === 'charlie') { // keep the rest of the script on one path: Bravo plays the next match
      assert.equal(pools(d, 'charlie').funded, 0);
    }
  });

  await step('restart after the hold period: winnings become withdrawable', async () => {
    await stop();
    const d = live();
    for (const h of d.finance.cashHolds) if (!h.releasedAt) h.releaseAt = new Date(Date.now() - 1000).toISOString();
    fs.writeFileSync(dbFile, JSON.stringify(d, null, 2));
    await boot();
    await waitFor(() => cashOf(live(), 'alpha').available === 3600, 15000, 'hold release');
  });

  await step('owner example: 5 backed Tokens + $5 Real Money → winner $9, fee $1', async () => {
    const before = live();
    const feeBefore = -bal(before, 'revenue:match_fees');
    const bravoBackingBefore = -bal(before, 'player:' + U.bravo.id + ':token_backing');
    const m = await playCashMatch('alpha', 'bravo', 5, 'bravo', { creatorSource: 'cash', joinerSource: 'tokens' });
    const d = live();
    assert.deepEqual([m.cashStakes[U.alpha.id].cashCents, m.cashStakes[U.alpha.id].tokenCents], [500, 0], 'Alpha staked $5 Real Money');
    assert.deepEqual([m.cashStakes[U.bravo.id].cashCents, m.cashStakes[U.bravo.id].tokenCents], [0, 500], 'Bravo staked 5 backed Tokens');
    assert.equal(cashOf(d, 'bravo').hold, 900, 'winner $9');
    assert.equal(-bal(d, 'revenue:match_fees') - feeBefore, 100, 'fee $1');
    assert.equal(bravoBackingBefore - -bal(d, 'player:' + U.bravo.id + ':token_backing'), 500, 'the staked Tokens\' $5 backing moved into the match');
    assert.equal(cashOf(d, 'alpha').available, 3100);
    assert.equal(bal(d, 'match:' + m.id + ':escrow'), 0, 'escrow empty after settling');
  });

  await step('withdrawal: no identity check, payout method, fee shown and confirmed, one request per key, payout confirmed', async () => {
    // Owner decision: no KYC. The payout method is the first thing asked for.
    let r = await post('alpha', '/wallet/withdraw', { amount: '20', requestKey: 'wk_a1', acceptWithdrawTerms: '1' });
    assert.match(msgOf(r), /payout method/);
    assert.ok(!live().users.find((u) => u.id === U.alpha.id).kyc, 'no identity check was needed');
    const wallet = await get('alpha', '/wallet');
    assert.match(wallet.body, /data-fee-fixed="200" data-fee-percent="5"/, 'the form knows the fee for the live preview');
    assert.match(wallet.body, /Example: withdraw \$20\.00, fee \$3\.00, you receive \$17\.00/, 'the fee and payout are shown before confirming');
    assert.ok(!/Verify my identity/.test(wallet.body), 'no identity step on the Wallet');
    r = await post('alpha', '/wallet/payout-method', { label: 'Test bank', account: 'TESTACCT-0001' });
    assert.match(msgOf(r), /saved/);
    r = await post('alpha', '/wallet/withdraw', { amount: '20', requestKey: 'wk_a2', quotedPayoutCents: '2000' });
    assert.match(msgOf(r), /fee changed.*pays you \$17\.00/, 'a payout the server does not agree with is never sent: ' + msgOf(r));
    assert.equal(live().finance.withdrawals.filter((w) => w.userId === U.alpha.id).length, 0);
    const burst = await Promise.all(Array.from({ length: 5 }, () => post('alpha', '/wallet/withdraw', { amount: '20', requestKey: 'wk_same', quotedPayoutCents: '1700' })));
    assert.ok(burst.every((x) => x.status === 303));
    let d = live();
    const mine = d.finance.withdrawals.filter((w) => w.userId === U.alpha.id);
    assert.equal(mine.length, 1, 'five identical requests → one withdrawal');
    assert.equal(mine[0].status, 'approved');
    assert.deepEqual([mine[0].tokenbloxFeeCents, mine[0].payoutCents], [300, 1700], '$20 → $3 fee, $17 paid out');
    assert.equal(cashOf(d, 'alpha').available, 1100, 'reserved at once');
    r = await post('alpha', '/wallet/withdraw', { amount: '20', requestKey: 'wk_other' });
    assert.match(msgOf(r), /in progress|24 hours|minimum withdrawal/, 'limits still apply: ' + msgOf(r));
    await waitFor(() => live().finance.withdrawals.find((w) => w.id === mine[0].id).payoutRef, 15000, 'payout sent to the provider');
    await ownerCode();
    r = await post('owner', '/admin/finance/sandbox/payout', { withdrawalId: mine[0].id, action: 'paid' });
    assert.match(msgOf(r), /confirmed as paid/, msgOf(r));
    r = await post('owner', '/admin/finance/sandbox/payout', { withdrawalId: mine[0].id, action: 'paid' });
    d = live();
    const w = d.finance.withdrawals.find((x) => x.id === mine[0].id);
    assert.equal(w.status, 'completed');
    assert.equal(journal.journal(d).filter((e) => e.kind === 'payout_completed' && e.refs?.withdrawalId === w.id).length, 1, 'paid once');
    assert.equal(cashOf(d, 'alpha').withdrawn, 2000);
  });

  await step('purchase → VIP → tip (VIP only, exact backing moves, no duplicates)', async () => {
    let d = live();
    if (pools(d, 'charlie').funded < 1000) { await buy('charlie', 'pkg_20').then((id) => pay('charlie', id)); d = live(); }
    const vipTwice = await Promise.all([post('charlie', '/shop/vip', { requestKey: 'vip_c1' }), post('charlie', '/shop/vip', { requestKey: 'vip_c1' })]);
    assert.ok(vipTwice.some((r) => /VIP is active/.test(msgOf(r))), vipTwice.map(msgOf).join(' | '));
    d = live();
    assert.equal(d.finance.shopOrders.filter((s) => s.userId === U.charlie.id && s.sku === 'vip').length, 1, 'one VIP sale');
    const notVip = await request('POST', '/wallet/tip', { who: 'bravo', form: { acceptFinal: '1', username: U.alpha.username, amountPreset: 'custom', amountTokens: '1', requestKey: 'tip_b1' }, headers: { accept: 'application/json' } });
    assert.equal(notVip.status, 403, 'only VIP players can tip');
    const before = live();
    const tip = () => request('POST', '/wallet/tip', { who: 'charlie', form: { acceptFinal: '1', username: U.alpha.username, amountPreset: 'custom', amountTokens: '2', requestKey: 'tip_c1' }, headers: { accept: 'application/json' } });
    const tips = await Promise.all([tip(), tip()]);
    assert.ok(tips.every((t) => t.status === 200), tips.map((t) => t.body).join(' | '));
    d = live();
    assert.equal(d.ledger.filter((e) => e.type === 'tip_sent' && e.userId === U.charlie.id).length, 1, 'one tip');
    assert.equal(pools(d, 'alpha').funded - pools(before, 'alpha').funded, 200);
    assert.equal(bal(before, 'player:' + U.alpha.id + ':token_backing') - bal(d, 'player:' + U.alpha.id + ':token_backing'), 200, '$2 backing moved with the tip');
    assert.equal(-bal(d, 'revenue:tips') || 0, 0, 'tips are never revenue');
  });

  await step('purchase → shop → revenue → analytics', async () => {
    const shop = lib('shop.js');
    const item = shop.ITEMS.find((i) => !i.hidden && shop.onSale(i) && i.type === 'avatar' && shop.priceFor(i).priceCents > 0 && shop.priceFor(i).priceCents <= 500);
    const r = await post('bravo', '/shop/buy', { type: 'avatar', itemId: item.id, requestKey: 'shop_b1' });
    assert.match(msgOf(r), /is yours/, msgOf(r));
    const again = await post('bravo', '/shop/buy', { type: 'avatar', itemId: item.id, requestKey: 'shop_b1' });
    const d = live();
    assert.equal(d.finance.shopOrders.filter((s) => s.userId === U.bravo.id && s.requestKey === 'shop_b1').length, 1, 'charged once (' + msgOf(again) + ')');
    assert.ok(-bal(d, 'revenue:shop') >= shop.priceFor(item).priceCents, 'revenue recorded');
    const a = await get('owner', '/admin/analytics?range=all');
    assert.equal(a.status, 200);
    const t = await get('bravo', '/transactions');
    assert.ok(t.body.includes(item.name) || /Shop|shop/.test(t.body), 'the purchase is in the player\'s history');
  });

  await step('paid gift card → redeem → cash match → cancel refunds it', async () => {
    const id = await buy('charlie', 'pkg_5', 'giftcard');
    await pay('charlie', id);
    const page = await get('charlie', '/wallet/orders/' + id);
    const code = (page.body.match(/class="fin-secret"><code>([^<]+)<\/code>/) || [])[1];
    assert.ok(code, 'the buyer sees the code once paid');
    const r = await post('delta', '/wallet/redeem', { code });
    assert.equal(r.status, 303);
    let d = live();
    assert.equal(pools(d, 'delta').funded, 500, 'redeemed as backed Tokens');
    assert.equal(bal(d, 'giftcard:' + id + ':backing'), 0, 'the card\'s backing moved to the redeemer');
    const again = await post('bravo', '/wallet/redeem', { code });
    assert.equal(pools(live(), 'bravo').funded, pools(d, 'bravo').funded, 'single use (' + msgOf(again) + ')');
    const c = await post('delta', '/matches/create', { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: '5', cashEntryDollars: '5', stakeSource: 'tokens', acceptCashTerms: '1', platformPreference: 'both', visibility: 'public' });
    const mid = (c.location.match(/mat_[a-f0-9]+/) || [])[0];
    assert.ok(mid, 'Delta can play with the gift card Tokens');
    assert.equal(pools(live(), 'delta').funded, 0);
    await post('delta', '/matches/' + mid + '/cancel-before-start', {});
    d = live();
    assert.equal(pools(d, 'delta').funded, 500, 'cancelling returns the stake in the same form');
  });

  await step('owner funding → staff budget → staff grant', async () => {
    await ownerCode();
    let r = await post('owner', '/admin/finance/budgets', { staffId: U.mod.id, daily: '10', monthly: '50' });
    assert.match(msgOf(r), /Budget saved/, msgOf(r));
    r = await post('owner', '/admin/finance/budgets/fund', { staffId: U.mod.id, amount: '10', reason: 'Event rewards' });
    assert.match(msgOf(r), /funded/, msgOf(r));
    const before = live();
    // A staff grant needs the staff member's own fresh two-step code (owner decision 13).
    r = await post('mod', '/admin/users/' + U.delta.id + '/grant', { amountTokens: '3', reason: 'Community event prize', returnTo: '/admin/players' });
    assert.match(msgOf(r), /two-step/, 'no code, no grant: ' + msgOf(r));
    const mfa = lib('mfa.js');
    const setup = await post('mod', '/admin/finance/mfa/start', {});
    const modSecret = (setup.body.match(/class="fin-secret"><code>([A-Z2-7 ]+)<\/code>/) || [])[1]?.replace(/ /g, '');
    assert.ok(modSecret, 'a Mod without Finance can set up two-step codes');
    const on = await post('mod', '/admin/finance/mfa/confirm', { code: mfa.codeAt(modSecret, mfa.stepAt()) });
    assert.match(on.body, /Two-step codes are on/);
    assert.ok(on.body.includes('href="/admin/finance/two-step"'), 'the Mod is sent back to the staff two-step page');
    r = await post('mod', '/admin/users/' + U.delta.id + '/grant', { amountTokens: '3', reason: 'Community event prize', returnTo: '/admin/players' });
    assert.match(msgOf(r), /granted/, msgOf(r));
    const d = live();
    assert.equal(pools(d, 'delta').funded - pools(before, 'delta').funded, 300);
    assert.equal(bal(d, 'reserved:staff:' + U.mod.id) - bal(before, 'reserved:staff:' + U.mod.id), 300, 'paid from the money set aside');
    r = await post('mod', '/admin/users/' + U.delta.id + '/grant', { amountTokens: '50', reason: 'Too much for the budget', returnTo: '/admin/players' });
    assert.doesNotMatch(msgOf(r), /granted/, 'over the budget is refused');
  });

  await step('chargeback after spending → exposure, hold, alert; refund before spending', async () => {
    await ownerCode();
    const before = live();
    assert.match(await providerAction(charlieOrder, 'chargeback'), /applied/);
    const d = live();
    assert.equal(order(d, charlieOrder).status, 'charged_back');
    assert.ok(d.finance.holds.some((h) => h.userId === U.charlie.id && !h.releasedAt), 'the account is on hold');
    assert.ok((d.securityEvents || []).some((e) => /chargeback/.test(e.type)), 'an alert is raised');
    assert.ok(d.finance.exposures.length > before.finance.exposures.length || pools(d, 'charlie').funded < pools(before, 'charlie').funded, 'Tokens taken back or the shortfall recorded');
    const tip = await request('POST', '/wallet/tip', { who: 'charlie', form: { acceptFinal: '1', username: U.alpha.username, amountPreset: 'custom', amountTokens: '1', requestKey: 'tip_c2' }, headers: { accept: 'application/json' } });
    assert.notEqual(tip.status, 200, 'a held account cannot pass Tokens on');
    const rid = await buy('delta', 'pkg_5');
    await pay('delta', rid);
    assert.match(await providerAction(rid, 'refund'), /applied/);
    assert.equal(order(live(), rid).status, 'refunded');
    assert.equal(pools(live(), 'delta').funded, pools(d, 'delta').funded, 'the refunded Tokens left again');
    // Owner decision: a hold ends on its own once nothing is owed for its order. Delta's refund
    // left nothing owed, so the next tick ends it; Charlie still owes the spent Tokens.
    await waitFor(() => !live().finance.holds.some((h) => h.userId === U.delta.id && h.orderId === rid && !h.releasedAt), 15000, 'the refund hold to end on its own');
    let d2 = live();
    assert.ok(d2.auditLog.some((e) => e.action === 'payment_hold_lifted' && e.targetId === U.delta.id && e.after?.automatic === true), 'the automatic lift is audited');
    assert.ok(d2.notifications.some((n) => n.userId === U.delta.id && n.title === 'Payment hold lifted'), 'the player is told');
    const exposure = d2.finance.exposures.find((x) => x.orderId === charlieOrder && !x.resolvedAt);
    assert.ok(exposure, 'Charlie spent Tokens before the chargeback');
    const cbHold = d2.finance.holds.find((h) => h.userId === U.charlie.id && h.orderId === charlieOrder && h.kind === 'chargeback' && !h.releasedAt);
    assert.ok(cbHold, 'still held after the tick while the Tokens are owed');
    // Admin → Finance and the player's analytics page show the hold with its actions.
    const page = (await get('owner', '/admin/finance')).body;
    assert.ok(page.includes('/admin/finance/payment-holds/' + cbHold.id + '/lift') && page.includes('/admin/finance/exposures/' + exposure.id + '/recover'), 'Admin → Finance lists the hold');
    assert.ok((await get('owner', '/admin/analytics/players/' + U.charlie.id)).body.includes('/admin/finance/payment-holds/' + cbHold.id + '/lift'), 'and so does the player page');
    // Lifting by hand: the owner only, a fresh two-step code and a reason.
    await post('mod', '/admin/finance/payment-holds/' + cbHold.id + '/lift', { reason: 'Looks fine to me, lifting it' });
    assert.ok(!live().finance.holds.find((h) => h.id === cbHold.id).releasedAt, 'a Mod without Finance cannot lift it');
    assert.match(msgOf(await post('owner', '/admin/finance/payment-holds/' + cbHold.id + '/lift', { reason: 'ok' })), /at least 10/);
    const lifted = await post('owner', '/admin/finance/payment-holds/' + cbHold.id + '/lift', { reason: 'Charlie repaid through support ticket 7', next: 'analytics' });
    assert.match(lifted.location, new RegExp('^/admin/analytics/players/' + U.charlie.id), 'back to the player page');
    assert.match(msgOf(lifted), /lifted/);
    d2 = live();
    assert.equal(d2.finance.holds.find((h) => h.id === cbHold.id).releasedBy, U.owner.id);
    assert.ok(d2.auditLog.some((e) => e.action === 'payment_hold_lifted' && e.actorUserId === U.owner.id && e.reason === 'Charlie repaid through support ticket 7'), 'audited with the reason');
    assert.ok((d2.securityEvents || []).some((e) => e.type === 'payment_hold_lifted' && e.userId === U.charlie.id), 'and a security event');
    assert.ok(d2.finance.exposures.some((x) => x.id === exposure.id && !x.resolvedAt), 'the exposure stays on record');
  });

  await step('free match with 0 Tokens: create, join, ready, result, ranks (legacy frozen)', async () => {
    assert.equal(live().settings.finance.legacyTokensUsable === true, false, 'legacy Tokens stay frozen');
    const ledgerBefore = live().ledger.length, journalBefore = (live().finance.journal || []).length;
    const page = await get('echo', '/matches/create');
    assert.match(page.body, /name="entryPreset" value="free"/, 'the create page offers Free');
    const c = await post('echo', '/matches/create', { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: '5', entryPreset: 'free', platformPreference: 'both', visibility: 'public', spectatorVisible: '1' });
    const id = (c.location.match(/mat_[a-f0-9]+/) || [])[0];
    assert.ok(id, 'free match created with 0 Tokens: ' + msgOf(c));
    const room = await get('foxtrot', '/matches/' + id);
    assert.match(room.body, /Free match: no entry and no prize/, 'the match room explains it');
    assert.match(msgOf(await post('foxtrot', '/matches/' + id + '/join', {})), /Joined/);
    for (const who of ['echo', 'foxtrot']) await post(who, '/matches/' + id + '/ready', {});
    await new Promise((r) => setTimeout(r, 1100));
    const notes = [];
    for (const who of ['echo', 'foxtrot']) notes.push(msgOf(await post(who, '/matches/' + id + '/report', { winnerId: U.echo.id })));
    const d = live(), m = d.matches.find((x) => x.id === id);
    assert.equal(m.status, 'settled', 'settled: ' + notes.join(' | '));
    assert.equal(m.free, true); assert.equal(m.prizeCents, 0); assert.equal(m.feeCents, 0);
    assert.equal(d.ledger.length, ledgerBefore, 'no Token moved');
    assert.equal((d.finance.journal || []).length, journalBefore, 'no money moved');
    const echo = d.users.find((u) => u.id === U.echo.id), fox = d.users.find((u) => u.id === U.foxtrot.id);
    assert.ok(Number(echo.rating) > Number(fox.rating), 'the result moved the ratings (rank)');
    assert.equal(store.userBalance(d, U.echo.id), 0); assert.equal(store.userBalance(d, U.foxtrot.id), 0);
    const settled = await get('echo', '/matches/' + id);
    assert.match(settled.body, /Free match · the result counts for ranks/);
    assert.match(settled.body, /name="type" value="rematch"/, 'Rematch is offered');
    assert.ok(!/name="type" value="double"/.test(settled.body), 'no Double for a free match');
  });

  await step('crash (SIGKILL) during writes, restart, records intact', async () => {
    const burst = Array.from({ length: 6 }, (_, i) => post('bravo', '/notifications/read-all', {}).catch(() => null));
    await new Promise((r) => setTimeout(r, 30));
    await stop('SIGKILL');
    await Promise.all(burst);
    await boot();
    const d = live();
    const critical = security.integrityCheck(d).filter((i) => i.severity === 'critical');
    assert.deepEqual(critical, [], 'no critical integrity issues');
    assert.deepEqual(economy.backingIssues(d), [], 'backed Tokens = recorded backing');
    assert.deepEqual(journal.verify(d), [], 'journal balanced and sealed');
    const fin = await get('owner', '/admin/finance');
    assert.equal(fin.status, 200);
    assert.match(fin.body, /id="sandbox"/);
  });

  await stop();
  if (serverErrors.length) { console.error(serverErrors.join('\n')); throw new Error('the server logged errors'); }
  console.log('TokenBlox money workflow tests passed (' + passed.length + ' workflows over HTTP, sandbox mode)');
})().catch(async (e) => { await stop('SIGKILL').catch(() => {}); console.error(e); process.exit(1); });
