'use strict';
// Withdrawal safety (owner review, October 2026), in memory, both manual payout methods on (USDT on
// Ethereum and Bitcoin; nothing is sent and no chain is read: starting a payout is bookkeeping):
//   A. Starting a payout checks the player again: a payment hold, a restricted account or a risk
//      signal raised after the withdrawal was approved stops it (USDT and Bitcoin), and Admin →
//      Finance shows why instead of the Start button.
//   B. Staff can hold or reject an approved withdrawal whose payout was not started; once started,
//      only the payout steps apply.
//   C. A withdrawal to a coin that is switched off is refused when it is requested (nothing is
//      reserved); one approved before the switch-off can be rejected (the money goes back).
//   D. TokenBlox's own USDT payout wallet can never be a player's address (as for Bitcoin).
//   Rules: no waiting time for new accounts; withdrawals pause 10 minutes (not 72 hours) after a
//   payout address change; old saved 7-day / 72-hour values no longer apply. Terms (owner
//   decisions): KYC is not routine, only where a law, a payment provider or a specific compliance
//   requirement needs it; Tokens are never withdrawn as crypto, but may buy crypto gift cards.
// Each part runs on its own and every failing part is listed (so the same file run against the
// previous code shows which problems it had).
//
//   node scripts/withdrawal-safety-smoke.js
const crypto = require('crypto');
const assert = require('node:assert/strict');

process.env.LEDGER_SECRET = process.env.LEDGER_SECRET || 'withdrawal-safety-ledger-key-0123456789';
process.env.PF_QUIET_SECURITY_LOG = '1';
process.env.TOKENBLOX_SANDBOX = '1';
process.env.TESTPAY_WEBHOOK_SECRET = 'withdrawal-safety-testpay-0123456789';
for (const k of ['NODE_ENV', 'ETH_RPC_URL_2', 'BTC_MIN_CONFIRMATIONS', 'BTC_PRICE_SOURCES', 'BTC_PRICE_MAX_SPREAD_PCT', 'BTC_RATE_LOCK_HOURS']) delete process.env[k];
const PAYOUT_WALLET = '0x' + 'ab'.repeat(20);
const BTC_WALLET = 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu';
const usdtOn = () => Object.assign(process.env, { PAYOUTS_MANUAL_USDT: '1', ETH_RPC_URL: 'http://127.0.0.1:9/eth', PAYOUT_FROM_ADDRESS: PAYOUT_WALLET });
const btcOn = () => Object.assign(process.env, { PAYOUTS_MANUAL_BTC: '1', BTC_API_URL: 'http://127.0.0.1:9/api1', BTC_API_URL_2: 'http://127.0.0.1:9/api2', PAYOUT_BTC_FROM_ADDRESSES: BTC_WALLET, BTC_PRICE_TEST_BASE: 'http://127.0.0.1:9/prices' });
usdtOn(); btcOn();

const store = require('../lib/store');
const journal = require('../lib/journal');
const economy = require('../lib/economy');
const payments = require('../lib/payments');
const cash = require('../lib/cash');
const terms = require('../lib/terms');
const btcCheck = require('../lib/btcCheck');
const btcPayout = require('../lib/btcPayout');
const fa = require('../lib/financeAdmin');
const financehtml = require('../lib/financehtml');

let checks = 0;
const failed = [];
const ok = (c, m) => { assert.ok(c, m); checks++; };
const eq = (a, b, m) => { assert.deepEqual(a, b, m); checks++; };
const DAY = 86400000, MIN = 60000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function step(name, fn) {
  try { await fn(); console.log('  ok  ' + name); } catch (e) { failed.push(name); console.log('  FAIL ' + name + '\n       ' + String(e && e.message || e).split('\n')[0]); }
}

const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();
const person = (n, username, extra = {}) => ({ id: 'usr_00000000000000' + String(n).padStart(2, '0'), username, displayName: username, discordId: '97000000000000' + String(n).padStart(4, '0'), accountStanding: 'good', connections: { roblox: { connected: true, userId: String(79500 + n), username: username + 'RBX' } }, createdAt: iso(40 * DAY), ...extra });
const OWNER = person(1, 'Boss', { isAdmin: true, staffRole: 'owner' });
const NAMES = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo', 'Foxtrot', 'Golf'];
const ADDR = ['0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed', '0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359', '0xdbF03B407c01E7cD3CBea99509d93f8DDDC8C6FB', '0xD1220A0cf47c7B9Be7A2E6BA89F429762e7b9aDb'];
const BTC_ADDR = 'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr';

// Every player has $100 of released winnings (posted directly: these checks are about withdrawals).
function world() {
  const db = store.defaultDb();
  const players = NAMES.map((n, i) => person(11 + i, n));
  db.users = [structuredClone(OWNER), ...players];
  store.normalizeDb(db);
  economy.ensureLegacyBaseline(db);
  journal.post(db, { kind: 'test_setup', idemKey: 'test:setup', refs: {}, lines: [{ account: 'provider:testpay:settled', currency: 'USD', amount: 500000 }, ...players.map((p) => ({ account: 'player:' + p.id + ':cash:available', currency: 'USD', amount: -10000 })), { account: 'equity:owner_capital', currency: 'USD', amount: -500000 + 10000 * players.length }] });
  for (const p of players) terms.accept(db, db.users.find((u) => u.id === p.id), 'withdrawals', null);
  return db;
}
const ID = Object.fromEntries([['Boss', OWNER.id], ...NAMES.map((n, i) => [n, person(11 + i, n).id])]);
const U = (db, name) => db.users.find((u) => u.id === ID[name]);
const owner = (db) => U(db, 'Boss');
const available = (db, name) => cash.cashBalances(db, U(db, name).id).available;
const usdtAddress = (db, name, account) => cash.setPayoutDestination(db, U(db, name), { provider: 'manual_usdt', label: 'USDT (Ethereum, ERC-20)', account });
const ask = (db, name, cents, opts = {}) => cash.requestWithdrawal(db, U(db, name), cents, { requestKey: 'k_' + crypto.randomBytes(4).toString('hex'), ...opts });
function btcAsk(db, name, cents) {
  btcCheck.setPriceForTests({ usdPerBtcCents: 6700000, sources: [{ name: 'coinbase', cents: 6700000 }, { name: 'kraken', cents: 6700000 }], at: Date.now() });
  if (!(U(db, name).payoutDestinations || []).some((d) => d.provider === 'manual_btc' && !d.removedAt)) {
    const d = cash.setPayoutDestination(db, U(db, name), { provider: 'manual_btc', label: 'Bitcoin (BTC)', account: BTC_ADDR });
    assert.ok(d.ok, JSON.stringify(d));
  }
  const q = btcPayout.issueQuote(U(db, name));
  return ask(db, name, cents, { btcQuote: btcPayout.readQuote(U(db, name), q.token) });
}
const page = (db) => financehtml.financePage(db, owner(db), {});
const books = (db) => eq([...journal.verify(db), ...economy.backingIssues(db)].map((i) => i.key), [], 'books balanced');

(async () => {
  console.log('Withdrawal safety checks');

  await step('Rules: a new account can withdraw at once (no 7-day wait)', async () => {
    const db = world();
    U(db, 'Alpha').createdAt = new Date().toISOString();
    ok(usdtAddress(db, 'Alpha', ADDR[0]).ok, 'address saved');
    const r = ask(db, 'Alpha', 2000);
    ok(r.ok && r.withdrawal.status === 'approved', 'a one-minute-old account withdraws $20: ' + JSON.stringify(r.error || r.withdrawal.status));
    books(db);
  });

  await step('Rules: withdrawals pause 10 minutes after a payout address change (not 72 hours)', async () => {
    const db = world();
    eq(fa.settings(db).destinationCooldownMinutes, 10, 'the setting is 10 minutes');
    ok(usdtAddress(db, 'Bravo', ADDR[0]).ok, 'first address');
    ok(ask(db, 'Bravo', 2000).ok, 'a first address has no wait');
    const first = fa.ensure(db).withdrawals.find((w) => w.userId === U(db, 'Bravo').id);
    cash.cancelWithdrawal(db, U(db, 'Bravo'), first.id);
    first.createdAt = iso(2 * DAY);
    const changed = usdtAddress(db, 'Bravo', ADDR[1]);
    ok(changed.ok && changed.destination.replacedId, 'address changed');
    ok((db.notifications || []).some((n) => n.userId === U(db, 'Bravo').id && /withdrawals open again in 10 minutes/.test(n.message || n.body || n.text || '')), 'the player is told: 10 minutes');
    const soon = ask(db, 'Bravo', 2000, { nowMs: Date.now() + 5 * MIN });
    ok(/10 minutes after a change/.test(soon.error || ''), '5 minutes later: refused (' + soon.error + ')');
    const later = ask(db, 'Bravo', 2000, { nowMs: Date.now() + 11 * MIN });
    ok(later.ok, '11 minutes later: requested (' + (later.error || 'ok') + ')');
    // Values saved by the earlier settings form do not bring the old waits back.
    db.settings.finance = { ...(db.settings.finance || {}), destinationCooldownHours: 72, newAccountWaitDays: 7 };
    U(db, 'Charlie').createdAt = new Date().toISOString();
    ok(usdtAddress(db, 'Charlie', ADDR[2]).ok && ask(db, 'Charlie', 2000).ok, 'old saved 7-day / 72-hour values no longer apply');
    books(db);
  });

  await step('Rules: KYC only where required; gift cards (crypto too) are purchases, not withdrawals (terms)', async () => {
    // What the player reads and accepts (title and text; the third item is a server-only lawyer note).
    const shown = (doc) => terms.DOCS[doc].sections.map(([title, html]) => title + ' ' + html).join(' ');
    const routine = /we verify your identity|pass identity checks|sanctions lists|specialised provider|before your first withdrawal we|identity checks before/i;
    for (const doc of ['payments', 'cash', 'withdrawals']) ok(!routine.test(shown(doc)), doc + ' terms claim no routine identity, age or sanctions check');
    ok(/do not normally need identity documents/.test(shown('withdrawals')) && /a law, a payment provider or a specific compliance requirement/.test(shown('withdrawals')), 'withdrawals: identity documents only where a law, a provider or compliance needs them');
    ok(/18 or older/.test(shown('cash')), 'the age requirement itself stays in the cash-match terms');
    ok(/cannot be withdrawn, sold or exchanged for money or cryptocurrency/.test(shown('payments')) && /Gift card store/.test(shown('payments')) && /cryptocurrency gift cards/.test(shown('payments')) && /not a withdrawal/.test(shown('payments')), 'payments: Tokens are never withdrawn as crypto, but can buy crypto gift cards (a purchase)');
    ok(/not a withdrawal/.test(shown('withdrawals')), 'withdrawals: buying a gift card is not a withdrawal');
    const tos = require('../lib/legal').termsPage(null), how = require('../lib/legal').howItWorksPage(null);
    ok(!/no real-world monetary value|have no cash value|does not offer deposits or withdrawals|age or identity at any time/.test(tos + how), 'Terms of Service: no statement that the money features contradict');
    ok(/not a withdrawal/.test(tos) && /a law, a payment provider or a specific compliance requirement/.test(tos) && /\/terms\/money\/withdrawals/.test(tos), 'Terms of Service: gift cards are purchases; identity only where required; links to the money terms');
  });

  await step('D. TokenBlox\'s own USDT payout wallet is refused as a player\'s address', async () => {
    const db = world();
    for (const a of [PAYOUT_WALLET, PAYOUT_WALLET.toUpperCase().replace('0X', '0x')]) {
      const r = usdtAddress(db, 'Delta', a);
      ok(/own payout wallet/.test(r.error || ''), 'refused when saving: ' + JSON.stringify(r.error || 'saved'));
    }
    // An address saved before this check existed is refused when the payout starts.
    const u = U(db, 'Delta');
    u.payoutDestinations = [{ id: 'dest_old', provider: 'manual_usdt', label: 'USDT', account: PAYOUT_WALLET, accountHint: 'x', verifiedAt: iso(DAY), replacedId: null, createdAt: iso(DAY) }];
    const w = ask(db, 'Delta', 2000).withdrawal;
    ok(w && w.status === 'approved', 'requested');
    const s = cash.startManualPayout(db, owner(db), w.id);
    ok(/payout wallet itself/.test(s.error || ''), 'start refused: ' + JSON.stringify(s.error || 'started'));
    eq(w.status, 'approved', 'nothing started');
  });

  await step('A. A payment hold after approval stops the USDT payout; Admin shows why', async () => {
    const db = world();
    ok(usdtAddress(db, 'Echo', ADDR[3]).ok, 'address');
    const w = ask(db, 'Echo', 2000).withdrawal;
    eq(w.status, 'approved', 'approved automatically');
    const h = payments.hold(db, U(db, 'Echo').id, 'Refund recorded for a purchase', null, 'refund');
    const s = cash.startManualPayout(db, owner(db), w.id);
    ok(/payment hold/.test(s.error || ''), 'start refused: ' + JSON.stringify(s.error || 'started'));
    eq(w.status, 'approved', 'not started');
    const html = page(db);
    ok(html.includes('Blocked: The player has a payment hold') && !html.includes('/admin/finance/payouts/' + w.id + '/start'), 'Payouts to send shows the reason and no Start button');
    ok(html.includes('Payout blocked: The player has a payment hold'), 'Withdrawals shows it too');
    h.releasedAt = new Date().toISOString();
    ok(cash.startManualPayout(db, owner(db), w.id).ok, 'after the hold is lifted the payout starts');
    books(db);
  });

  await step('A. A restricted account stops the payout (USDT and Bitcoin)', async () => {
    const db = world();
    ok(usdtAddress(db, 'Foxtrot', ADDR[0]).ok, 'address');
    const wu = ask(db, 'Foxtrot', 2000).withdrawal;
    const wb = btcAsk(db, 'Golf', 2000).withdrawal;
    ok(wu && wb, 'both requested');
    U(db, 'Foxtrot').accountStanding = 'restricted';
    U(db, 'Golf').bannedAt = new Date().toISOString();
    ok(/restricted/.test(cash.startManualPayout(db, owner(db), wu.id).error || ''), 'USDT refused');
    ok(/restricted/.test(btcPayout.start(db, owner(db), wb.id).error || ''), 'Bitcoin refused');
    eq([wu.status, wb.status], ['approved', 'approved'], 'neither started');
  });

  await step('A + B. A risk signal after approval stops the Bitcoin payout until staff hold and approve it again', async () => {
    const db = world();
    const w = btcAsk(db, 'Alpha', 2000).withdrawal;
    eq(w.status, 'approved', 'approved automatically');
    const approvedAt = Date.parse(w.history.filter((x) => x.status === 'approved').pop().at);
    fa.ensure(db).riskFlags.push({ id: 'risk_test', userId: U(db, 'Alpha').id, type: 'cash_match_review', detail: 'unusual match', createdAt: new Date(approvedAt + 1).toISOString() });
    const s = btcPayout.start(db, owner(db), w.id);
    ok(/risk signal/.test(s.error || ''), 'start refused: ' + JSON.stringify(s.error || 'started'));
    ok(page(db).includes('Blocked: A risk signal'), 'Admin shows why');
    await sleep(5);
    ok(cash.review(db, owner(db), w.id, 'hold', 'Checking the flagged match').ok, 'staff hold the approved withdrawal');
    eq(w.status, 'on_hold', 'on hold');
    ok(cash.review(db, owner(db), w.id, 'approve', 'The match was fine').ok, 'and approve it again');
    ok(btcPayout.start(db, owner(db), w.id).ok, 'the payout starts after the new approval');
    ok(/already processing/.test(cash.review(db, owner(db), w.id, 'reject', 'Too late').error || ''), 'a started payout can no longer be rejected or held');
  });

  await step('B. An approved withdrawal (not started) can be rejected; the money goes back', async () => {
    const db = world();
    ok(usdtAddress(db, 'Bravo', ADDR[1]).ok, 'address');
    const w = ask(db, 'Bravo', 2000).withdrawal;
    eq([w.status, available(db, 'Bravo')], ['approved', 8000], 'approved, $20 reserved');
    const html = page(db);
    ok(html.includes('/admin/finance/withdrawals/' + w.id + '/reject') && html.includes('/admin/finance/withdrawals/' + w.id + '/hold') && !html.includes('/admin/finance/withdrawals/' + w.id + '/approve'), 'Withdrawals offers Hold and Reject for it');
    ok(cash.review(db, owner(db), w.id, 'reject', 'The player asked us to stop it').ok, 'rejected');
    eq([w.status, available(db, 'Bravo')], ['rejected', 10000], 'the $20 is back');
    ok(/already rejected/.test(cash.review(db, owner(db), w.id, 'reject', 'Twice').error || ''), 'once');
    books(db);
  });

  await step('C. A withdrawal to a coin that is switched off is refused at once; nothing is reserved', async () => {
    const db = world();
    const w = btcAsk(db, 'Charlie', 2000).withdrawal;
    eq(w.status, 'approved', 'a Bitcoin withdrawal approved while Bitcoin was on');
    ok(cash.review(db, owner(db), w.id, 'reject', 'Reset for the test').ok, 'reset');
    delete process.env.PAYOUTS_MANUAL_BTC;
    try {
      const before = available(db, 'Charlie');
      const r = ask(db, 'Charlie', 2000, { btcQuote: { usdPerBtcCents: 6700000 } });
      ok(/Bitcoin.*not available right now/.test(r.error || ''), 'refused: ' + JSON.stringify(r.error || 'requested'));
      eq(available(db, 'Charlie'), before, 'nothing reserved');
      // One approved before the switch-off cannot start, but staff can reject it.
      btcOn();
      const late = btcAsk(db, 'Delta', 2000).withdrawal;
      delete process.env.PAYOUTS_MANUAL_BTC;
      ok(/not switched on/.test(btcPayout.start(db, owner(db), late.id).error || ''), 'it cannot start while Bitcoin is off');
      ok(cash.review(db, owner(db), late.id, 'reject', 'Bitcoin payouts are paused').ok, 'so staff reject it');
      eq(available(db, 'Delta'), 10000, 'and the money is back');
    } finally { btcOn(); }
    books(db);
  });

  console.log(failed.length ? '\nWithdrawal safety checks FAILED: ' + failed.length + ' part(s): ' + failed.join(' | ') : 'TokenBlox withdrawal safety checks passed (' + checks + ' checks: payout start re-checks holds, restrictions and new risk signals; approved withdrawals can be held or rejected; switched-off coins refused; own payout wallet refused; no new-account wait; 10-minute address-change pause; terms: KYC only where required, gift cards are purchases)');
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
