'use strict';
// Customer / Admin information separation (owner request, October 2026). Customers see what they
// need to use TokenBlox, understand their rights and manage their money: prices, fees (paid to
// NOWPayments, named as the crypto payment provider), totals, payment and refund status, Tokens
// added, balance types (backed or not) and holds. They never see internal finance (reserves,
// shortfalls, margins), fraud and security mechanics, provider diagnostics, risk flags, secrets or
// configuration. Internal detail stays in the authorised Admin pages.
//
//   Part A (in memory): the wallet's Tokens by type (Available / Pending / Legacy, never Bonus
//     Tokens), the payment-hold notice (the player's text, never the internal reason), order
//     statuses ("Tokens added" only once credited, Pending never called usable, a held payment
//     "being reviewed"), the Privacy Policy and money terms (no security thresholds, detection
//     methods, backups detail or treasury accounting; rights, processors, NOWPayments, backing
//     and refunds still there), and player-facing refusals.
//   Part B (HTTP, the real server.js in a throw-away folder with NOWPayments and Helius set up
//     with marker secrets): every customer page and JSON answer a guest and a player can open
//     carries none of the internal markers, secrets or variable names; a player cannot open
//     another player's order; guests, players, Staff and Moderators (default permissions) are
//     refused Admin → Finance, Analytics (and its CSV export), Security and player finance; the
//     owner sees the internal detail there.
//
//   node scripts/disclosure-smoke.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');

process.env.LEDGER_SECRET = process.env.LEDGER_SECRET || 'disclosure-smoke-ledger-key-0123456789ab';
process.env.PF_QUIET_SECURITY_LOG = '1';
delete process.env.NODE_ENV;
for (const k of Object.keys(process.env)) if (/^(NOWPAYMENTS_|SOL_RPC_URL|ETH_RPC_URL|BTC_API_URL|TOKENBLOX_SANDBOX|TESTPAY_)/.test(k)) delete process.env[k];

const APP = path.join(__dirname, '..');
const store = require('../lib/store');

let checks = 0;
const ok = (c, m) => { assert.ok(c, m); checks++; };
const eq = (a, b, m) => { assert.deepEqual(a, b, m); checks++; };
const DAY = 86400000;
const iso = (ms = 0) => new Date(Date.now() + ms).toISOString();
const person = (n, username, extra = {}) => ({ id: 'usr_00000000000000' + String(n).padStart(2, '0'), username, displayName: username, discordId: '97000000000000' + String(n).padStart(4, '0'), accountStanding: 'good', connections: { roblox: { connected: true, userId: String(81000 + n), username: username + 'RBX' } }, onboarding: { completedAt: iso(-30 * DAY) }, notificationPreferences: {}, createdAt: iso(-40 * DAY), ...extra });
const OWNER = person(1, 'Boss', { isAdmin: true, staffRole: 'owner' });
const STAFF = person(2, 'Stafford', { isAdmin: true, staffRole: 'admin' });
const MOD = person(3, 'Moddy', { isAdmin: true, staffRole: 'mod' });
const ALPHA = person(11, 'Alpha');
const BETA = person(12, 'Beta');

// Internal detail planted in the data and the environment: none of it may reach a customer.
const SECRETS = { NOWPAYMENTS_API_KEY: 'np-secret-api-key-MARKER-9f3a', NOWPAYMENTS_IPN_SECRET: 'np-secret-ipn-MARKER-77c1', SOL_RPC_URL: 'http://127.0.0.1:1/?api-key=HELIUS-SECRET-MARKER' };
const MARK = { risk: 'INTERNAL-RISK-MARKER', hold: 'INTERNAL-HOLD-MARKER', review: 'INTERNAL-REVIEW-MARKER', provider: 'INTERNAL-PROVIDER-ERROR-MARKER' };
// Words that describe internal systems. (Customer texts may say "reserved" for a withdrawal amount;
// they never talk about TokenBlox's reserves.)
const INTERNAL = [/\breserves\b/i, /business funds/i, /liquidity/i, /profit margin/i, /shortfall/i, /riskFlags?/, /risk score/i, /NOWPAYMENTS_[A-Z_]+/, /SOL_RPC_URL|ETH_RPC_URL|BTC_API_URL/, /is_fee_paid_by_user/, /payout_hash|outcome_amount/, /signupIp|tokenHash/, /CF_EDGE_SECRET|LEDGER_SECRET/, /same (internet )?connection/i, /logged as a risk signal|through a VPN or while travelling|unknown location, a VPN or Tor|Tor or a blocked lookup/, /too many (new )?(TokenBlox )?accounts/i, /Discord accounts? must be at least/i, /most recent 3,000/, /hourly backups/i];
const leaks = (text) => [...Object.values(SECRETS), ...Object.values(MARK)].filter((m) => text.includes(m)).concat(INTERNAL.filter((re) => re.test(text)).map(String));

function seedWorld(db) {
  db.users.push(structuredClone(OWNER), structuredClone(STAFF), structuredClone(MOD), structuredClone(ALPHA), structuredClone(BETA));
  store.normalizeDb(db);
  db.finance = db.finance || {};
  const f = db.finance;
  f.orders = f.orders || []; f.holds = f.holds || []; f.exposures = f.exposures || []; f.riskFlags = f.riskFlags || [];
  // Alpha: a NOWPayments payment held by the strict shortfall policy (internal figures inside).
  f.orders.push({ id: 'ord_00000000000000a1', userId: ALPHA.id, kind: 'tokens', provider: 'nowpayments', status: 'created', cryptoCoin: 'USDT', tokens: 1000, priceCents: 1000, totalCents: 1000, createdAt: iso(-3600000), checkoutStartedAt: iso(-3600000), nowpaymentsError: MARK.provider,
    nowpayments: { invoiceId: '4500000001', invoiceUrl: 'https://nowpayments.io/payment/?iid=4500000001', coin: 'USDT', payCurrency: 'usdterc20', network: 'Ethereum network (ERC-20)', fixedRate: true, feePaidByUser: true, createdAt: iso(-3600000), reuseUntil: iso(-60000), estimate: { amount: '10', at: iso(-3600000) },
      payments: [{ id: '6000000001', seenAt: iso(-3000000), status: 'finished', payAmount: '11.16', actuallyPaid: '11.16', outcomeAmount: '9.9', outcomeCurrency: 'usdterc20', payoutHash: '0x' + 'ab'.repeat(32), done: iso(-2000000), checkedAt: iso(-2000000), review: MARK.review }],
      shortfallHold: { paymentId: '6000000001', status: 'open', at: iso(-2000000), fee: { status: 'ok', feeCents: 10, shortfallCents: 10, shortfall: '0.1', paid: '11.16', asked: '11.16', forwarded: '9.9', price: '10', buyerFee: '1.16', coin: 'USDT', reason: MARK.review }, api: { payment_id: '6000000001' } } } });
  // Beta: an order of their own (Alpha must not open it).
  f.orders.push({ id: 'ord_00000000000000b1', userId: BETA.id, kind: 'tokens', provider: 'nowpayments', status: 'created', cryptoCoin: 'BTC', tokens: 500, priceCents: 500, totalCents: 500, createdAt: iso(-60000), nowpayments: { invoiceId: '4500000002', invoiceUrl: 'https://nowpayments.io/payment/?iid=4500000002', coin: 'BTC', payCurrency: 'btc', network: 'Bitcoin network', createdAt: iso(-60000), reuseUntil: iso(3000000), payments: [] } });
  // A payment hold with an internal reason and the text the player is given instead.
  f.holds.push({ id: 'hold_00000000000001', userId: ALPHA.id, reason: MARK.hold + ': USDT reached the payout address after a refund', customerText: 'a payment on your account needs a check', orderId: null, kind: 'review', createdAt: iso(-600000), releasedAt: null });
  f.riskFlags.push({ id: 'risk_0000000000000001', userId: ALPHA.id, type: 'cash_match_review', detail: MARK.risk + ': opponents used the same internet connection', createdAt: iso(-600000) });
  db.notifications = db.notifications || [];
  db.notifications.push({ id: 'ntf_00000000000000a1', userId: ALPHA.id, type: 'wallet', title: 'Payment being reviewed', message: 'Your payment for order ord_00000000000000a1 is being reviewed. Contact Support if you need assistance.', href: '/wallet/orders/ord_00000000000000a1', createdAt: iso(-60000), readAt: null });
  return db;
}

(async () => {
  // ---------------- A. in memory ----------------
  {
    const db = seedWorld(store.defaultDb());
    const U = (p) => db.users.find((u) => u.id === p.id);
    const v9 = require('../lib/v9html'), ph = require('../lib/paymenthtml'), legal = require('../lib/legal');
    // Wallet: Tokens by type, each saying whether it is backed; never Bonus Tokens.
    db.ledger.push({ id: 'led_a1', userId: ALPHA.id, amountCents: 700, pool: 'funded', type: 'payment_credit', createdAt: iso(-DAY) }, { id: 'led_a2', userId: ALPHA.id, amountCents: 500, pool: 'funded_pending', type: 'payment_credit', createdAt: iso(-3600000) }, { id: 'led_a3', userId: ALPHA.id, amountCents: 300, pool: 'promo', type: 'promo_grant', createdAt: iso(-90 * DAY) });
    db.promoLedger = db.promoLedger || [];
    db.promoLedger.push({ id: 'prm_a1', userId: ALPHA.id, amountCents: 900, type: 'giveaway_prize', createdAt: iso(-DAY) });
    const wallet = String(v9.walletPage(db, U(ALPHA)));
    const kinds = wallet.slice(wallet.indexOf('class="token-kinds"'), wallet.indexOf('</dl>', wallet.indexOf('class="token-kinds"')) + 5).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    ok(/Available 7 Tokens Backed by money\. Ready to use\./.test(kinds), 'Available Tokens, backed and usable: ' + kinds);
    ok(/Pending 5 Tokens Backed, but not usable yet/.test(kinds), 'Pending Tokens are backed and never called usable');
    ok(/Legacy 3 Tokens Not backed by money\. Frozen/.test(kinds), 'Legacy Tokens say they are not backed (and frozen)');
    ok(/Tokens can't be withdrawn|Tokens can&#39;t be withdrawn/.test(wallet), 'and that Tokens are not withdrawable');
    ok(!/bonus/i.test(kinds), 'Bonus Tokens are not part of the breakdown');
    const holdBar = wallet.slice(wallet.indexOf('id="payment-hold"'), wallet.indexOf('</div>', wallet.indexOf('id="payment-hold"')));
    ok(/PAYMENT HOLD/.test(holdBar) && /a payment on your account needs a check/.test(holdBar) && /Contact Support/.test(holdBar), 'the payment hold is shown with the player\'s text and a Support link');
    eq(leaks(wallet), [], 'the wallet shows no internal detail');
    // The order page: a held payment is "being reviewed", nothing internal.
    const held = db.finance.orders[0];
    const heldPage = String(ph.orderPage(db, U(ALPHA), held));
    ok(/Being reviewed/.test(heldPage) && /Your payment is being reviewed\. Contact Support if you need assistance\./.test(heldPage), 'a held payment reads as being reviewed');
    ok(!/Tokens added/.test(heldPage), 'never "Tokens added" before they are');
    ok(/NOWPayments \(our cryptocurrency payment provider\)/.test(heldPage) && /Ethereum network \(ERC-20\)/.test(heldPage), 'NOWPayments is named as the crypto payment provider, with the network');
    ok(/href="\/terms\/money\/payments"/.test(heldPage) && /Refunds/.test(heldPage), 'with the refund information link');
    ok(!/1\.5%/.test(heldPage), 'no unverified fixed fee percentage');
    eq(leaks(heldPage), [], 'the held order shows no internal detail');
    // Statuses: credited Tokens only, Pending never usable.
    const status = (o) => String(ph.orderPage(db, U(ALPHA), o)).match(/<h1>([^<]*)<\/h1>/)[1];
    const base = { id: 'ord_00000000000000a2', userId: ALPHA.id, kind: 'tokens', provider: 'nowpayments', cryptoCoin: 'BTC', tokens: 500, priceCents: 500, totalCents: 500, createdAt: iso(), nowpayments: { invoiceId: '1', payments: [] } };
    eq([status({ ...base, status: 'created' }), status({ ...base, status: 'captured', instant: true }), status({ ...base, status: 'captured' }), status({ ...base, status: 'settled' }), status({ ...base, status: 'cleared' }), status({ ...base, status: 'charged_back' }), status({ ...base, status: 'failed' })],
      ['Waiting for payment', 'Paid – Tokens added', 'Paid – Tokens added (pending, not usable yet)', 'Paid – Tokens added (pending, not usable yet)', 'Complete – Tokens available', 'Payment reversed', 'Failed'], 'order statuses');
    ok(/not usable yet/.test(String(ph.orderPage(db, U(ALPHA), { ...base, status: 'captured' }))) && !/clearing|settle/i.test(String(ph.orderPage(db, U(ALPHA), { ...base, status: 'captured' }))), 'Pending Tokens explained without "clearing" or "settle"');
    ok(/did not complete/.test(String(ph.orderPage(db, U(ALPHA), { ...base, status: 'failed' }))), 'a failed payment says so');
    // Privacy Policy: general security wording, rights and processors kept.
    const privacy = String(legal.privacyPage(null));
    eq(leaks(privacy), [], 'the Privacy Policy shows no security thresholds, detection methods or backup detail');
    for (const keep of ['NOWPayments', 'Helius', 'Cloudflare', 'Railway', 'ask staff to review your case', 'backups within 30 days', 'audit log']) ok(privacy.includes(keep), 'the Privacy Policy still says: ' + keep);
    // Money terms: backing, balance types, refunds and NOWPayments kept; no treasury accounting.
    const money = fs.readFileSync(path.join(APP, 'lib', 'terms.js'), 'utf8');
    for (const gone of ['sets aside $1', 'becomes TokenBlox revenue', 'not TokenBlox income', 'have no money behind them', 'set aside the money behind them', 'Backed (clearing)', 'from its own wallets']) ok(!money.includes(gone), 'the money terms no longer say: ' + gone);
    for (const keep of ['backed by $1 of money', 'NOWPayments', 'Bonus Tokens', 'Legacy Tokens', 'cannot be withdrawn', 'Refunds', 'payment hold', 'processed manually', 'no payout time is guaranteed', 'shared internet connection alone']) ok(money.includes(keep), 'the money terms still say: ' + keep);
    // Player-facing refusals: plain words, the internal reason kept for Admin.
    const cash = require('../lib/cash');
    const fa = require('../lib/financeAdmin'), realActive = fa.realMoneyActive;
    fa.realMoneyActive = () => true;
    try {
      const o = cash.open(db);
      ok(!/reserve|records|balances/i.test(o.error || '') && ['reserves', 'integrity', undefined].includes(o.reason), 'Real Money closed: a plain message (' + o.error + '), the reason only in .reason');
    } finally { fa.realMoneyActive = realActive; }
    ok(!/Tor|blocked lookup/.test(require('../lib/countries').blockMessage(db, { headers: {} }, U(ALPHA), 'token_purchase') || ''), 'country checks never name detection methods');
  }
  console.log('Part A passed (' + checks + ' checks)');

  // ---------------- B. over HTTP ----------------
  const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-disclosure-'));
  let child = null;
  const serverErrors = [];
  process.on('exit', () => { if (child && !child.killed) child.kill('SIGKILL'); try { fs.unlinkSync(path.join(SANDBOX, 'node_modules')); } catch {} try { fs.rmSync(SANDBOX, { recursive: true, force: true }); } catch {} });
  for (const item of ['server.js', 'package.json', 'lib', 'public']) fs.cpSync(path.join(APP, item), path.join(SANDBOX, item), { recursive: true });
  fs.mkdirSync(path.join(SANDBOX, 'data'), { recursive: true });
  fs.symlinkSync(path.join(APP, 'node_modules'), path.join(SANDBOX, 'node_modules'), 'junction');
  const sstore = require(path.join(SANDBOX, 'lib', 'store.js'));
  const dbFile = path.resolve(sstore.DB_FILE);
  assert.ok(dbFile.startsWith(SANDBOX + path.sep));
  const seed = seedWorld(sstore.defaultDb());
  const sauth = require(path.join(SANDBOX, 'lib', 'auth.js'));
  const sessions = Object.fromEntries([['owner', OWNER], ['staff', STAFF], ['mod', MOD], ['alpha', ALPHA], ['beta', BETA]].map(([k, u]) => [k, sauth.createSession(seed, u.id, { ip: '127.0.0.1', userAgent: 'disclosure-smoke' })]));
  fs.writeFileSync(dbFile, JSON.stringify(seed, null, 2));
  const PORT = 9300 + Math.floor(Math.random() * 500);
  child = spawn(process.execPath, ['server.js'], { cwd: SANDBOX, stdio: ['ignore', 'ignore', 'pipe'], env: { PATH: process.env.PATH, NODE_ENV: 'development', PORT: String(PORT), LEDGER_SECRET: process.env.LEDGER_SECRET, PF_QUIET_SECURITY_LOG: '1', PF_TEST_NO_COOLDOWNS: '1', PUBLIC_URL: 'http://127.0.0.1:' + PORT, ...SECRETS, NOWPAYMENTS_OWNER_TEST: '1', NOWPAYMENTS_API_BASE: 'http://127.0.0.1:1/v1', NOWPAYMENTS_USDT_ADDRESS: '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359', NOWPAYMENTS_BTC_ADDRESS: 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq' } });
  child.stderr.on('data', (d) => { const t = String(d); if (/Error|TypeError|ReferenceError/.test(t) && !/^\{"security"/.test(t) && !/ECONNREFUSED|fetch failed/.test(t)) serverErrors.push(t.slice(0, 600)); });
  const request = (method, p, { who = null, headers = {} } = {}) => new Promise((resolve, reject) => {
    const rq = http.request({ host: '127.0.0.1', port: PORT, method, path: p, headers: { ...(who ? { cookie: 'pf_session=' + sessions[who] } : {}), ...headers } }, (res) => { let data = ''; res.setEncoding('utf8'); res.on('data', (x) => { data += x; }); res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location || '', type: String(res.headers['content-type'] || ''), body: data })); });
    rq.on('error', reject); rq.end();
  });
  const waitFor = async (fn, ms, what) => { const end = Date.now() + ms; while (Date.now() < end) { try { if (await fn()) return; } catch {} await new Promise((r) => setTimeout(r, 150)); } throw new Error('timed out waiting for ' + what); };
  try {
    await waitFor(async () => (await request('GET', '/login')).status === 200, 20000, 'server start');
    // Customer pages (HTML) and answers (JSON) as a guest and as a player: nothing internal.
    const guestPages = ['/', '/privacy', '/terms', '/terms/money/payments', '/terms/money/cash', '/terms/money/withdrawals', '/tournaments', '/leaderboard', '/rules', '/how-it-works'];
    const playerPages = [...guestPages, '/matches', '/wallet', '/wallet/orders', '/wallet/orders/ord_00000000000000a1', '/transactions', '/shop', '/gift-cards', '/gift-cards/mine', '/support', '/settings', '/notifications', '/players/Alpha', '/players/Beta', '/history'];
    const jsonAnswers = ['/api/search/players?q=Be', '/api/players/Beta/card', '/api/players/Beta/compare'];
    for (const p of guestPages) { const r = await request('GET', p); ok(r.status < 500, 'guest ' + p + ' answers (' + r.status + ')'); eq(leaks(r.body), [], 'guest ' + p + ': no internal detail'); }
    for (const p of playerPages) { const r = await request('GET', p, { who: 'alpha' }); ok(r.status < 500, 'player ' + p + ' answers (' + r.status + ')'); if (process.env.SHOW) console.log('player', r.status, p); eq(leaks(r.body), [], 'player ' + p + ': no internal detail'); }
    for (const p of jsonAnswers) {
      for (const who of [null, 'alpha']) {
        const r = await request('GET', p, { who, headers: { accept: 'application/json' } });
        ok(r.status < 500, (who || 'guest') + ' JSON ' + p + ' answers (' + r.status + ')');
        eq(leaks(r.body), [], (who || 'guest') + ' JSON ' + p + ': no internal detail');
        if (/json/.test(r.type) && r.status === 200) for (const key of ['balanceCents', 'ledger', 'finance', 'holds', 'riskFlags', 'payoutDestinations', 'signupIp', 'sessions', 'tokenHash', 'residency', 'location', 'ip']) ok(!new RegExp('"' + key + '"').test(r.body), (who || 'guest') + ' JSON ' + p + ' has no "' + key + '" field');
      }
    }
    const order = await request('GET', '/wallet/orders/ord_00000000000000a1', { who: 'alpha' });
    ok(order.status === 200 && /Your payment is being reviewed/.test(order.body) && /NOWPayments/.test(order.body), 'the player\'s held order: being reviewed, NOWPayments named');
    const wallet = await request('GET', '/wallet', { who: 'alpha' });
    ok(/a payment on your account needs a check/.test(wallet.body) && !wallet.body.includes(MARK.hold), 'the wallet hold notice uses the player\'s text');
    // Another player's order is not found; a guest is sent to sign in.
    eq((await request('GET', '/wallet/orders/ord_00000000000000b1', { who: 'alpha' })).status, 404, 'a player cannot open another player\'s order');
    ok((await request('GET', '/wallet/orders/ord_00000000000000a1')).status !== 200, 'a guest cannot open an order');
    // Admin finance, analytics, security and player finance: refused for everyone but the owner.
    const ADMIN = ['/admin/finance', '/admin/finance/players', '/admin/finance/players/' + ALPHA.id, '/admin/analytics', '/admin/analytics/export.csv?type=ledger', '/admin/security'];
    const adminMarkers = (body) => [MARK.risk, MARK.hold, MARK.review, MARK.provider, 'Held: less than the price arrived', 'Payment providers', 'Security events'].filter((m) => body.includes(m));
    for (const who of [null, 'alpha', 'staff', 'mod']) {
      for (const p of ADMIN) {
        const r = await request('GET', p, { who });
        ok(r.status !== 200 || (!/sec-table/.test(r.body) && !adminMarkers(r.body).length), (who || 'guest') + ' is refused ' + p + ' (' + r.status + ')'); if (process.env.SHOW) console.log(who || 'guest', r.status, p, r.location.slice(0, 60));
        eq(adminMarkers(r.body), [], (who || 'guest') + ' ' + p + ': no internal detail');
        eq(leaks(r.body).filter((x) => !/same \(internet \)\?connection/.test(x)), [], (who || 'guest') + ' ' + p + ': no secrets');
      }
    }
    // The owner sees the internal detail where it belongs.
    const fin = await request('GET', '/admin/finance', { who: 'owner' });
    ok(fin.status === 200 && /Held: less than the price arrived/.test(fin.body) && fin.body.includes('ord_00000000000000a1'), 'the owner sees the held payment in Admin → Finance');
    ok(!fin.body.includes(SECRETS.NOWPAYMENTS_API_KEY) && !fin.body.includes(SECRETS.NOWPAYMENTS_IPN_SECRET) && !fin.body.includes('HELIUS-SECRET-MARKER'), 'even the owner never sees the secrets themselves');
    const sec = await request('GET', '/admin/security', { who: 'owner' });
    ok(sec.status === 200, 'the owner opens Admin → Security');
    eq(serverErrors, [], 'no server errors');
  } finally {
    if (child && !child.killed) child.kill('SIGKILL');
  }
  console.log('TokenBlox customer/admin disclosure checks passed (' + checks + ' checks)');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
