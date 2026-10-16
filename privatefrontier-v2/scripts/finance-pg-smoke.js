// PostgreSQL finance storage (lib/financeStore) against a real, throwaway PostgreSQL server.
//
//   node scripts/finance-pg-smoke.js
//
// Starts a private PostgreSQL cluster in a temporary folder (initdb + pg_ctl, Unix socket only,
// no TCP), runs every scenario in its own database and child process, then deletes it all.
// It never connects to any other database and never touches data/db.json. When the PostgreSQL
// server binaries are not installed it says so and exits 0 (set FINANCE_PG_REQUIRED=1 to make
// that a failure). PG_BIN can point at the folder holding initdb and pg_ctl.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn, spawnSync, execFileSync } = require('child_process');
const assert = require('node:assert/strict');

const APP = path.join(__dirname, '..');
const ALL_SCENARIOS = ['migrate', 'importAndConstraints', 'tamperedImport', 'headOnlyImport', 'moneyFlow', 'autoPayout', 'xsollaHistory', 'bonusSwitch', 'staleInstance', 'recovery', 'saveDb', 'unavailable', 'timeouts'];
const SCENARIOS = process.env.PG_SMOKE_ONLY ? ALL_SCENARIOS.filter((n) => process.env.PG_SMOKE_ONLY.split(',').includes(n)) : ALL_SCENARIOS;

// ---------------------------------------------------------------- parent: the throwaway server
function findBin() {
  const ok = (dir) => dir && fs.existsSync(path.join(dir, 'initdb')) && fs.existsSync(path.join(dir, 'pg_ctl'));
  if (ok(process.env.PG_BIN)) return process.env.PG_BIN;
  try { for (const v of fs.readdirSync('/usr/lib/postgresql').sort((a, b) => Number(b) - Number(a))) if (ok('/usr/lib/postgresql/' + v + '/bin')) return '/usr/lib/postgresql/' + v + '/bin'; } catch {}
  try { const w = execFileSync('sh', ['-c', 'command -v initdb'], { encoding: 'utf8' }).trim(); if (w && ok(path.dirname(w))) return path.dirname(w); } catch {}
  return null;
}

async function parent() {
  const bin = findBin();
  if (!bin) {
    const msg = 'TokenBlox PostgreSQL finance tests skipped: PostgreSQL server binaries (initdb, pg_ctl) are not installed here.';
    if (process.env.FINANCE_PG_REQUIRED === '1') { console.error(msg); process.exit(1); }
    console.log(msg);
    return;
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-pg-'));
  const data = path.join(root, 'data'), sock = path.join(root, 'sock');
  fs.mkdirSync(sock);
  const asRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  // initdb refuses to run as root: use the postgres system account when we are root.
  const run = (cmd) => asRoot ? execFileSync('su', ['postgres', '-s', '/bin/sh', '-c', cmd], { stdio: 'pipe' }) : execFileSync('sh', ['-c', cmd], { stdio: 'pipe' });
  if (asRoot) execFileSync('chown', ['-R', 'postgres', root]);
  fs.chmodSync(root, 0o755);
  const port = 20000 + crypto.randomInt(9000);
  const q = (s) => "'" + s.replace(/'/g, "'\\''") + "'";
  let started = false;
  const cleanup = () => {
    if (started) { try { run(q(bin + '/pg_ctl') + ' -D ' + q(data) + ' -m immediate stop'); } catch {} started = false; }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch {}
  };
  process.on('exit', cleanup);
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { cleanup(); process.exit(1); });
  try {
    run(q(bin + '/initdb') + ' -D ' + q(data) + ' --auth=trust -U tb -E UTF8 --no-locale');
    run(q(bin + '/pg_ctl') + ' -D ' + q(data) + ' -l ' + q(path.join(root, 'pg.log')) + ' -w -o ' + q("-p " + port + " -k " + sock + " -c listen_addresses='' -c fsync=off") + ' start');
    started = true;
    const url = (db) => 'postgresql://tb@' + encodeURIComponent(sock) + ':' + port + '/' + db;
    const { Client } = require('pg');
    const admin = new Client({ connectionString: url('postgres') });
    await admin.connect();
    let n = 0;
    for (const name of SCENARIOS) {
      const dbName = 'tb_' + (++n) + '_' + name.toLowerCase();
      await admin.query('CREATE DATABASE ' + dbName);
      const env = { ...process.env, FINANCE_DATABASE_URL: url(dbName), FINANCE_DB_ALLOW_RAW: '1', NODE_ENV: 'test', LEDGER_SECRET: 'finance-pg-smoke-key-0123456789abcdef', TESTPAY_WEBHOOK_SECRET: 'testpay-secret-for-pg-smoke', PG_SMOKE_ROOT: root };
      if (name === 'staleInstance') { await admin.query('CREATE DATABASE ' + dbName + '_race'); await race({ ...env, FINANCE_DATABASE_URL: url(dbName + '_race') }); }
      const r = spawnSync(process.execPath, [__filename, '--child', name], { env, stdio: 'inherit', timeout: 120000 });
      assert.equal(r.status, 0, 'scenario ' + name + ' failed');
    }
    await admin.end();
    console.log('TokenBlox PostgreSQL finance tests passed (' + SCENARIOS.length + ' scenarios + a two-server race, PostgreSQL ' + path.basename(path.dirname(bin)) + ')');
  } catch (e) {
    try { console.error(fs.readFileSync(path.join(root, 'pg.log'), 'utf8').slice(-3000)); } catch {}
    throw e;
  } finally { cleanup(); }
}

// Two separate server processes start from the same file and try to spend the same purchased
// Tokens at the same moment. Exactly one may succeed.
async function race(env) {
  const seedFile = path.join(env.PG_SMOKE_ROOT, 'race-seed.json');
  const barrier = path.join(env.PG_SMOKE_ROOT, 'race-go');
  let r = spawnSync(process.execPath, [__filename, '--child', 'raceSeed'], { env: { ...env, RACE_SEED: seedFile }, stdio: 'inherit' });
  assert.equal(r.status, 0, 'race seed failed');
  // Both servers start from a database that already holds the history (the first start imports).
  r = spawnSync(process.execPath, [__filename, '--child', 'raceCheck'], { env: { ...env, RACE_SEED: seedFile, RACE_IMPORT_ONLY: '1' }, stdio: 'inherit' });
  assert.equal(r.status, 0, 'race import failed');
  const kids = [0, 1].map((i) => {
    const kid = spawn(process.execPath, [__filename, '--child', 'raceSpend'], { env: { ...env, RACE_SEED: seedFile, RACE_BARRIER: barrier, RACE_ID: String(i) }, stdio: ['ignore', 'pipe', 'inherit'] });
    kid.out = '';
    kid.done = new Promise((res) => kid.on('exit', (code) => res(code)));
    kid.ready = Promise.race([new Promise((res) => kid.stdout.on('data', (b) => { kid.out += b; if (kid.out.includes('ready')) res(); })), kid.done.then((c) => { throw new Error('race child exited early (' + c + ')'); })]);
    setTimeout(() => kid.kill('SIGKILL'), 60000).unref();
    return kid;
  });
  await Promise.all(kids.map((k) => k.ready));
  fs.writeFileSync(barrier, 'go');
  const codes = await Promise.all(kids.map((k) => k.done));
  assert.deepEqual(codes, [0, 0], 'race children crashed');
  const results = kids.map((k) => JSON.parse(k.out.split('\n').find((l) => l.startsWith('{'))));
  assert.equal(results.filter((x) => x.ok).length, 1, 'exactly one of two simultaneous spends succeeds: ' + JSON.stringify(results));
  assert.ok(results.some((x) => !x.ok && /position mismatch|chain mismatch|conflicting|could not serialize/i.test(x.error)), 'the other is refused by the database: ' + JSON.stringify(results));
  r = spawnSync(process.execPath, [__filename, '--child', 'raceCheck'], { env: { ...env, RACE_SEED: seedFile }, stdio: 'inherit' });
  assert.equal(r.status, 0, 'race check failed');
  fs.rmSync(barrier, { force: true });
}

// ---------------------------------------------------------------- children: one scenario each
function freshStore() {
  // A second, independent copy of the finance store module (as if it were another server).
  const p = require.resolve('../lib/financeStore');
  delete require.cache[p];
  return require(p);
}
function lib() {
  const store = require('../lib/store');
  return { store, finance: require('../lib/finance'), journal: require('../lib/journal'), security: require('../lib/security'), payments: require('../lib/payments'), giftcards: require('../lib/giftcards'), cash: require('../lib/cash'), v9: require('../lib/v9'), fs: require('../lib/financeStore') };
}
function user(id, username) {
  return { id, username, displayName: username, discordId: '3000000000000000' + id.slice(-2), platformPreference: 'both', mainRegion: 'EU', acceptableRegions: [], accountStanding: 'good', connections: {}, streamerMode: {}, notificationPreferences: {}, createdAt: new Date(Date.now() - 40 * 86400000).toISOString() };
}
function baseDb() {
  const { store } = lib();
  const db = store.defaultDb();
  db.users = [user('usr_01', 'Alpha'), user('usr_02', 'Bravo'), user('usr_03', 'Charlie'), user('usr_04', 'Delta'), { ...user('usr_09', 'Boss'), isAdmin: true, staffRole: 'owner' }];
  store.normalizeDb(db);
  db.settings.finance = { ...(db.settings.finance || {}), packages: [{ id: 'pkg_20', priceCents: 2000, tokens: 2000, bonusTokens: 0, active: true }, { id: 'pkg_5', priceCents: 729, tokens: 500, bonusTokens: 0, active: true }] };
  return db;
}
let evSeq = 0;
function webhook(db, body) {
  const { payments } = lib();
  const raw = JSON.stringify({ id: 'evt_' + (++evSeq) + '_' + crypto.randomBytes(4).toString('hex'), currency: 'USD', ...body });
  const t = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', process.env.TESTPAY_WEBHOOK_SECRET).update(t + '.' + raw).digest('hex');
  const r = payments.receiveWebhook(db, 'testpay', raw, { 'x-testpay-signature': 't=' + t + ',v1=' + sig });
  assert.equal(r.status, 200, JSON.stringify(r));
}
function buy(db, uid, pkg = 'pkg_20', kind = 'tokens') {
  const { payments } = lib();
  const r = payments.createOrder(db, db.users.find((u) => u.id === uid), { packageId: pkg, kind, providerName: 'testpay', termsVersion: 'test' });
  assert.ok(r.order, JSON.stringify(r));
  webhook(db, { type: 'captured', orderId: r.order.id, txnId: 'tx_' + r.order.id, amountCents: r.order.priceCents });
  return r.order;
}
function clear(db, o) {
  const { payments } = lib();
  webhook(db, { type: 'settled', orderId: o.id, amountCents: o.priceCents });
  payments.clearDue(db, Date.now() + 8 * 86400000);
}
// A few sealed entries of every kind (Token ledger, finance journal, orders, gift cards).
function sampleDb() {
  const { store } = lib();
  const db = baseDb();
  store.appendLedger(db, { legacySeed: true, userId: 'usr_01', amountCents: 10000, type: 'admin_adjustment', note: 'old promo' });
  store.appendLedger(db, { legacySeed: true, userId: 'usr_02', amountCents: 2500, type: 'gift_card_redeem', idemKey: 'giftcard:gft_old:usr_02', note: 'old card' });
  clear(db, buy(db, 'usr_03'));
  return db;
}
const rawOk = (fs2, sql, params) => { const r = fs2.raw(sql, params); assert.ok(!r.error, sql + ' → ' + r.error); return r.rows; };
const rawFails = (fs2, sql, params, re, why) => { const r = fs2.raw(sql, params); assert.ok(r.error, why + ' (the database accepted it)'); if (re) assert.ok(re.test(r.error), why + ': ' + r.error); return r; };

async function runChild(name) {
  const { store, finance, journal, security, payments, giftcards, cash, v9 } = lib();
  let fsx = lib().fs;
  const S = {
    migrate() {
      assert.ok(!fsx.raw('SELECT 1').error);
      assert.equal(fsx.init(baseDb()), 'in sync');
      const again = freshStore();
      assert.equal(again.init(baseDb()), 'in sync', 'a second start runs no migration twice');
      const rows = rawOk(again, 'SELECT version FROM fin_migrations');
      assert.equal(rows.length, require('../lib/financeStore/schema').MIGRATIONS.length, 'each migration is applied once');
      again.stop();
    },

    importAndConstraints() {
      const db = sampleDb();
      assert.ok(security.verifyLedger(db).ok);
      assert.equal(fsx.init(db), 'in sync');
      assert.equal(Number(rawOk(fsx, 'SELECT count(*) AS n FROM fin_ledger')[0].n), db.ledger.length, 'every ledger entry was imported');
      assert.equal(Number(rawOk(fsx, 'SELECT count(*) AS n FROM fin_journal')[0].n), db.finance.journal.length);
      const first = rawOk(fsx, 'SELECT raw FROM fin_ledger ORDER BY seq LIMIT 1')[0].raw;
      assert.equal(first.seal, db.ledger[0].seal, 'seals are kept exactly');
      assert.deepEqual(fsx.integrityIssues(db), [], 'database balances equal the website’s');
      assert.ok(/import/.test(rawOk(fsx, 'SELECT note FROM fin_imports')[0].note));
      // History is append-only.
      rawFails(fsx, 'UPDATE fin_ledger SET amount = amount + 100000 WHERE seq = 0', [], /append-only/, 'a ledger entry cannot be edited');
      rawFails(fsx, 'DELETE FROM fin_ledger WHERE seq = 0', [], /append-only/, 'a ledger entry cannot be deleted');
      rawFails(fsx, 'UPDATE fin_journal_lines SET amount = 1', [], /append-only/, 'a journal line cannot be edited');
      rawFails(fsx, 'DELETE FROM fin_journal', [], /append-only/, 'the journal cannot be deleted');
      // Duplicates.
      const ins = 'INSERT INTO fin_ledger (seq, id, user_id, amount, type, pool, idem_key, funding_ref, created_at, raw, raw_text) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now(),$9::jsonb,$10::text)';
      rawFails(fsx, ins, [1000, 'tx_dup', 'usr_02', 2500, 'gift_card_redeem', 'promo', 'giftcard:gft_old:usr_02', null, '{}', '{}'], /idem_key|unique/i, 'an idempotency key works once');
      rawFails(fsx, ins, [1001, db.ledger[0].id, 'usr_01', 1, 'x', 'promo', null, null, '{}', '{}'], /unique|fin_ledger_id/i, 'an id is unique');
      // Paid Tokens need a source, and a paid pool never goes below zero.
      rawFails(fsx, ins, [1002, 'tx_free_paid', 'usr_01', 5000, 'admin_adjustment', 'funded', null, null, '{}', '{}'], /check/i, 'paid Tokens cannot be created without a funding reference');
      rawFails(fsx, ins, [1003, 'tx_overspend', 'usr_03', -999999, 'shop_purchase', 'funded', null, null, '{}', '{}'], /check/i, 'a paid pool cannot go below zero');
      // Every journal entry balances, and a liability cannot flip sign.
      rawFails(fsx, "INSERT INTO fin_journal (seq, id, kind, created_at, raw, raw_text) VALUES (900, 'jr_x', 'x', now(), '{}', '{}'); INSERT INTO fin_journal_lines VALUES ('jr_x', 0, 'provider:testpay:settled', 'USD', 500)", null, /does not balance/, 'money cannot appear from nowhere');
      rawFails(fsx, "INSERT INTO fin_journal (seq, id, kind, created_at, raw, raw_text) VALUES (901, 'jr_y', 'x', now(), '{}', '{}'); INSERT INTO fin_journal_lines VALUES ('jr_y', 0, 'player:usr_01:cash:available', 'USD', 500), ('jr_y', 1, 'provider:testpay:settled', 'USD', -500)", null, /check/i, 'a player cannot owe TokenBlox Real Money');
      rawFails(fsx, "INSERT INTO fin_journal (seq, id, kind, created_at, raw, raw_text) VALUES (902, 'jr_z', 'x', now(), '{}', '{}'); INSERT INTO fin_journal_lines VALUES ('jr_z', 0, 'player:usr_01:token_backing', 'USD', 500), ('jr_z', 1, 'revenue:token_spend', 'USD', -500)", null, /check/i, 'purchased-Token backing cannot flip');
      // Provider events, transactions, withdrawal requests and gift card redemptions are unique.
      const rec = "INSERT INTO fin_records (kind, id, data) VALUES ($1, $2, $3)";
      rawOk(fsx, rec, ['paymentEvents', 'pe_a', { provider: 'testpay', eventId: 'evt_same' }]);
      rawFails(fsx, rec, ['paymentEvents', 'pe_b', { provider: 'testpay', eventId: 'evt_same' }], /unique|duplicate/i, 'a provider event is processed once');
      rawOk(fsx, rec, ['orders', 'ord_a', { provider: 'testpay', providerTxnId: 'tx_same' }]);
      rawFails(fsx, rec, ['orders', 'ord_b', { provider: 'testpay', providerTxnId: 'tx_same' }], /unique|duplicate/i, 'a provider transaction pays one order');
      rawOk(fsx, rec, ['withdrawals', 'wd_a', { userId: 'usr_01', requestKey: 'k1' }]);
      rawFails(fsx, rec, ['withdrawals', 'wd_b', { userId: 'usr_01', requestKey: 'k1' }], /unique|duplicate/i, 'a withdrawal request is made once');
      rawOk(fsx, "INSERT INTO fin_giftcard_redemptions (card_id, user_id) VALUES ('gft_q', 'usr_01')");
      rawFails(fsx, "INSERT INTO fin_giftcard_redemptions (card_id, user_id) VALUES ('gft_q', 'usr_01')", null, /duplicate|unique/i, 'a gift card is redeemed once per player');
      // A balance changed behind the website's back is reported.
      rawOk(fsx, "UPDATE fin_pool_balances SET amount = amount + 1 WHERE user_id = 'usr_03' AND pool = 'funded'");
      assert.ok(fsx.integrityIssues(db).some((i) => i.key === 'finance_db_mismatch:usr_03:funded'), 'a database/website mismatch is reported');
      assert.ok(security.integrityCheck(db).some((i) => i.key.startsWith('finance_db_mismatch:')), 'and shows in the integrity check');
    },

    tamperedImport() {
      const db = sampleDb();
      db.ledger[0].amountCents = 99999999; // edited after it was sealed
      assert.ok(/Import refused/.test(fsx.init(db)), 'a tampered file is never imported');
      assert.equal(Number(rawOk(fsx, 'SELECT count(*) AS n FROM fin_ledger')[0].n), 0, 'nothing was written');
      assert.equal(fsx.status().ok, false);
      db.users[0].displayName = 'Changed';
      assert.equal(fsx.commit(db), null, 'ordinary changes still save');
      store.appendLedger(db, { legacySeed: true, userId: 'usr_01', amountCents: 100, type: 'admin_adjustment', note: 'x' });
      assert.throws(() => fsx.commit(db), (e) => e.code === 'FINANCE_DB' && /paused/.test(e.message), 'money changes are refused');
    },

    // db.json was once swapped for an older copy: every entry seal checks out and only the saved
    // ledger end (data/ledger.head) differs. That is reported (security.verifyLedger's head flag)
    // but does not stop the first import, which checks the chains themselves.
    headOnlyImport() {
      const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-pg-head-'));
      process.env.PF_QUIET_SECURITY_LOG = '1'; // the reported swap is expected here
      try {
        for (const item of ['package.json', 'lib']) fs.cpSync(path.join(APP, item), path.join(sandbox, item), { recursive: true });
        fs.symlinkSync(path.join(APP, 'node_modules'), path.join(sandbox, 'node_modules'), 'junction');
        fs.mkdirSync(path.join(sandbox, 'data'));
        const dbFile = path.join(sandbox, 'data', 'db.json');
        fs.writeFileSync(dbFile, JSON.stringify(sampleDb()));
        const sSecurity = require(path.join(sandbox, 'lib', 'security'));
        sSecurity.useKeyFile(); // the ledger head is kept next to db.json, as on the website
        const sStore = require(path.join(sandbox, 'lib', 'store'));
        const sFs = require(path.join(sandbox, 'lib', 'financeStore'));
        let n = 0;
        const promo = () => { const d = sStore.loadDb(); sStore.appendLedger(d, { legacySeed: true, userId: 'usr_01', amountCents: 100, type: 'admin_adjustment', note: 'promo ' + (++n) }); sStore.saveDb(d); };
        let db = sStore.loadDb(); sStore.saveDb(db);
        promo(); const older = fs.readFileSync(dbFile); promo();
        fs.writeFileSync(dbFile, older); const t = new Date(Date.now() + 2000); fs.utimesSync(dbFile, t, t);
        db = sStore.loadDb(); sStore.saveDb(db); promo(); promo();
        db = sStore.loadDb();
        const v = sSecurity.verifyLedger(db);
        assert.equal(v.ok, false, 'the swap stays reported');
        assert.equal(v.head, true, 'as a problem with the saved end only');
        assert.ok(sSecurity.integrityCheck(db).some((i) => i.key === 'ledger_tampered' && i.head));
        assert.equal(sFs.init(db), 'in sync', 'the first import is not refused');
        assert.equal(Number(sFs.raw('SELECT count(*) AS n FROM fin_ledger').rows[0].n), db.ledger.length, 'every ledger entry was imported');
        sFs.stop();
      } finally { fs.rmSync(sandbox, { recursive: true, force: true }); }
    },

    // The whole money path, committed step by step, so every database rule is checked on it.
    moneyFlow() {
      const db = baseDb();
      assert.equal(fsx.init(db), 'in sync');
      const step = (what) => { try { fsx.commit(db); } catch (e) { throw new Error(what + ': ' + e.message); } assert.deepEqual(fsx.integrityIssues(db), [], what); };
      const a = buy(db, 'usr_01'); step('purchase captured');
      clear(db, a); step('purchase cleared');
      const b = buy(db, 'usr_02'); clear(db, b); step('second purchase');
      // $5 + $5 cash match → $9 winner, $1 fee (owner example).
      const creator = db.users[0], joiner = db.users[1];
      const r = v9._test.createMatch(db, creator, { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, prizeType: 'cash', cashEntryDollars: '5' }, { testCash: true });
      assert.ok(r.match, JSON.stringify(r.error));
      const m = r.match; m.joinerId = 'usr_02'; m.joinerPlayerIds = ['usr_02']; m.status = 'active';
      assert.ok(cash.lockStake(db, m, joiner, m.entryCents, { testOverride: true }).ok);
      step('cash stakes');
      v9._test.settle(db, m, 'usr_01', 'players', 'test'); step('cash settle');
      assert.equal(journal.balance(db, 'revenue:match_fees'), -100);
      cash.releaseHolds(db, Date.now() + 4 * 86400000); step('hold released');
      // Spending purchased Tokens, then the revenue sync.
      const shopLib = require('../lib/shop');
      const item = shopLib.ITEMS.find((i) => !i.hidden && shopLib.onSale(i) && shopLib.priceFor(i).priceCents <= 500);
      assert.ok(shopLib.buyItem(db, db.users[0], item.type, item.id).ok); step('shop sale earns revenue');
      fsx.commit(db); assert.ok(journal.balance(db, 'revenue:shop') < 0);
      // A paid gift card bought by one player, redeemed by another, then charged back.
      const g = buy(db, 'usr_03', 'pkg_5', 'giftcard'); clear(db, g); step('gift card bought'); // not instant: reserves count settled money only
      const card = db.giftCards.find((c) => c.orderId === g.id);
      assert.ok(giftcards.redeemGiftCard(db, db.users[3], giftcards.decryptCode(card.codeEnc)).transaction); step('gift card redeemed');
      const item2 = shopLib.ITEMS.find((i) => !i.hidden && shopLib.onSale(i) && i.id !== item.id && shopLib.priceFor(i).priceCents <= 500);
      assert.ok(shopLib.buyItem(db, db.users[3], item2.type, item2.id).ok); step('gift card spent');
      webhook(db, { type: 'chargeback', orderId: g.id, amountCents: g.priceCents }); step('gift card chargeback');
      assert.ok(journal.balance(db, 'expense:chargeback_losses') > 0);
      assert.equal(Number(rawOk(fsx, "SELECT count(*) AS n FROM fin_records WHERE kind = 'paymentEvents'")[0].n), db.finance.paymentEvents.length, 'every provider event is stored');
      const head = rawOk(fsx, "SELECT count FROM fin_chain_heads WHERE chain = 'ledger'")[0];
      assert.equal(Number(head.count), db.ledger.length);
      assert.deepEqual(security.integrityCheck(db).filter((i) => i.severity === 'critical'), []);
    },

    // Xsolla was removed (October 2026). Orders, payment events, ledger and journal entries it made
    // before stay valid: they commit to PostgreSQL, read back unchanged and pass every check. No new
    // Xsolla order can be made, and a later Xsolla event never moves anything.
    // The owner's Bonus Tokens switch is a finance setting: committed to PostgreSQL with it.
    bonusSwitch() {
      const db = baseDb(), promo = require('../lib/promo');
      assert.equal(fsx.init(db), 'in sync');
      const stored = () => rawOk(fsx, "SELECT data->'bonusTokens'->>'enabled' AS on FROM fin_records WHERE kind = 'settings' AND id = 'finance'")[0]?.on ?? null;
      const owner = db.users.find((u) => u.id === 'usr_09');
      assert.equal(promo.featureOn(db), false, 'off by default');
      assert.ok(promo.setFeature(db, owner, true, 'Spring promotion').ok); fsx.commit(db);
      assert.equal(stored(), 'true', 'ON is stored in PostgreSQL');
      assert.ok(promo.setFeature(db, owner, false, 'Promotion over').ok); fsx.commit(db);
      assert.equal(stored(), 'false', 'OFF is stored in PostgreSQL');
      assert.ok(promo.setFeature(db, db.users[0], true, 'not the owner').error, 'only the owner');
      assert.deepEqual(fsx.integrityIssues(db), []);
    },
    xsollaHistory() {
      const db = baseDb();
      assert.equal(fsx.init(db), 'in sync');
      const step = (what) => { try { fsx.commit(db); } catch (e) { throw new Error(what + ': ' + e.message); } assert.deepEqual(fsx.integrityIssues(db), [], what); };
      // A historical Xsolla order, as the removed integration wrote it: verified events applied once.
      const r = payments.createOrder(db, db.users[0], { packageId: 'pkg_20', providerName: 'testpay', termsVersion: 'v1' });
      assert.ok(r.order, JSON.stringify(r));
      Object.assign(r.order, { provider: 'xsolla', xsollaSku: 'tokenblox_pkg_20', xsollaOrderId: 777 });
      step('historical order');
      const ev = (type, extra = {}) => ({ eventId: 'xsolla:960001:' + type, type, orderId: r.order.id, txnId: '960001', amountCents: 2000, currency: 'USD', ...extra });
      assert.ok(payments.applyVerified(db, 'xsolla', ev('payment', { type: 'captured' })).applied); step('historical payment');
      assert.equal(finance.poolBalances(db, 'usr_01').funded_pending + finance.poolBalances(db, 'usr_01').funded, 2000, 'credited once');
      assert.ok(payments.applyVerified(db, 'xsolla', ev('refund', { type: 'refunded' })).applied); step('historical refund');
      assert.equal(rawOk(fsx, "SELECT data->>'status' AS s FROM fin_records WHERE kind = 'orders' AND id = '" + r.order.id + "'")[0].s, 'refunded');
      assert.equal(Number(rawOk(fsx, "SELECT count(*) AS n FROM fin_records WHERE kind = 'paymentEvents' AND data->>'provider' = 'xsolla'")[0].n), 2, 'both Xsolla events stored in PostgreSQL');
      // Nothing new through Xsolla.
      assert.equal(payments.createOrder(db, db.users[1], { packageId: 'pkg_20', providerName: 'xsolla', termsVersion: 'v1' }).error, 'That payment method is not available.');
      assert.equal(payments.receiveWebhook(db, 'xsolla', '{}', {}).status, 404, 'an Xsolla webhook is an unknown provider');
      step('after the refusals');
      const head = rawOk(fsx, "SELECT count FROM fin_chain_heads WHERE chain = 'ledger'")[0];
      assert.equal(Number(head.count), db.ledger.length, 'every ledger entry is in PostgreSQL');
      assert.deepEqual(security.integrityCheck(db).filter((i) => i.severity === 'critical'), []);
    },

    // One server keeps an old copy after another one already wrote: its write is refused.
    staleInstance() {
      const dbA = sampleDb();
      const dbB = JSON.parse(JSON.stringify(dbA));
      const A = fsx, B = freshStore();
      assert.equal(A.init(dbA), 'in sync');
      assert.equal(B.init(dbB), 'in sync');
      finance.debit(dbA, { userId: 'usr_03', amountCents: 2000, type: 'shop_purchase', note: 'spend on server A' });
      A.commit(dbA);
      finance.debit(dbB, { userId: 'usr_03', amountCents: 2000, type: 'shop_purchase', note: 'same Tokens on server B' });
      assert.throws(() => B.commit(dbB), (e) => e.code === 'FINANCE_DB' && /mismatch/.test(e.message), 'the second spend of the same Tokens is refused');
      assert.equal(B.status().ok, false, 'server B stops money changes until it restarts');
      const pools = rawOk(A, "SELECT amount FROM fin_pool_balances WHERE user_id = 'usr_03' AND pool = 'funded'");
      assert.equal(Number(pools[0].amount), 0, 'the Tokens were spent once');
      B.stop();
    },

    // The database committed but the JSON file was not written (a crash in between).
    recovery() {
      const db = sampleDb();
      assert.equal(fsx.init(db), 'in sync');
      const fileCopy = JSON.parse(JSON.stringify(db));
      const o = buy(db, 'usr_01'); clear(db, o);
      finance.debit(db, { userId: 'usr_01', amountCents: 700, type: 'shop_purchase', note: 'bought' });
      fsx.commit(db);
      const fresh = freshStore();
      assert.ok(/recovered \d+ entries/.test(fresh.init(fileCopy)), 'the restarted server takes the missing entries from the database');
      assert.equal(fileCopy.ledger.length, db.ledger.length);
      assert.equal(fileCopy.finance.journal.length, db.finance.journal.length);
      assert.deepEqual(finance.poolBalances(fileCopy, 'usr_01'), finance.poolBalances(db, 'usr_01'));
      assert.ok(fileCopy.finance.orders.some((x) => x.id === o.id), 'with the order record');
      assert.ok(security.verifyLedger(fileCopy).ok, 'recovered entries still verify against their seals');
      assert.deepEqual(journal.verify(fileCopy).filter((i) => i.severity === 'critical'), []);
      assert.deepEqual(fresh.integrityIssues(fileCopy), []);
      // A file that disagrees about history (not just behind) is refused.
      const forked = JSON.parse(JSON.stringify(fileCopy));
      forked.ledger[forked.ledger.length - 1].id = 'tx_other';
      assert.ok(/disagree/.test(freshStore().init(forked)), 'a different history is never merged');
      fresh.stop();
    },

    // The real saveDb/loadDb in a sandbox copy of the app (never data/db.json).
    saveDb() {
      const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-pg-app-'));
      try {
        for (const item of ['package.json', 'lib']) fs.cpSync(path.join(APP, item), path.join(sandbox, item), { recursive: true });
        fs.symlinkSync(path.join(APP, 'node_modules'), path.join(sandbox, 'node_modules'), 'junction');
        fs.mkdirSync(path.join(sandbox, 'data'));
        fs.writeFileSync(path.join(sandbox, 'data', 'db.json'), JSON.stringify(sampleDb()));
        const sStore = require(path.join(sandbox, 'lib', 'store'));
        const sFs = require(path.join(sandbox, 'lib', 'financeStore'));
        const sJournal = require(path.join(sandbox, 'lib', 'journal'));
        const fileLedger = () => JSON.parse(fs.readFileSync(path.join(sandbox, 'data', 'db.json'), 'utf8')).ledger.length;
        let db = sStore.loadDb();
        assert.equal(sFs.init(db), 'in sync');
        const before = db.ledger.length;
        sStore.appendLedger(db, { legacySeed: true, userId: 'usr_01', amountCents: 500, type: 'admin_adjustment', note: 'promo' });
        sStore.saveDb(db);
        assert.equal(fileLedger(), before + 1, 'saved to the file after the database');
        assert.equal(Number(sFs.raw('SELECT count(*) AS n FROM fin_ledger').rows[0].n), before + 1);
        // Something the website would allow but the database rules refuse: nothing is kept.
        db = sStore.loadDb();
        sJournal.post(db, { kind: 'bad', lines: [{ account: 'player:usr_02:token_backing', currency: 'USD', amount: 500 }, { account: 'revenue:token_spend', currency: 'USD', amount: -500 }] });
        assert.throws(() => sStore.saveDb(db), (e) => e.code === 'FINANCE_DB', 'the save fails');
        db = sStore.loadDb();
        assert.ok(!db.finance.journal.some((e) => e.kind === 'bad'), 'and the refused change is gone from memory');
        assert.equal(fileLedger(), before + 1, 'and from the file');
        db.users[0].displayName = 'Still works';
        sStore.saveDb(db);
        assert.equal(sFs.status().ok, true, 'a refused change does not stop later saves');
        sFs.stop();
      } finally { fs.rmSync(sandbox, { recursive: true, force: true }); }
    },

    // The database cannot be reached: the site keeps working, money stays still.
    // A commit whose answer does not arrive in time is never guessed (lib/financeStore/index.js).
    async timeouts() {
      const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-pg-timeout-'));
      const { Client } = require('pg');
      const locker = new Client({ connectionString: process.env.FINANCE_DATABASE_URL });
      try {
        for (const item of ['package.json', 'lib']) fs.cpSync(path.join(APP, item), path.join(sandbox, item), { recursive: true });
        fs.symlinkSync(path.join(APP, 'node_modules'), path.join(sandbox, 'node_modules'), 'junction');
        fs.mkdirSync(path.join(sandbox, 'data'));
        fs.writeFileSync(path.join(sandbox, 'data', 'db.json'), JSON.stringify(sampleDb()));
        const sStore = require(path.join(sandbox, 'lib', 'store'));
        const fresh = () => { const p = require.resolve(path.join(sandbox, 'lib', 'financeStore')); delete require.cache[p]; return require(p); };
        const pendingFile = path.join(sandbox, 'data', 'finance-pending.json');
        const dbCount = (f) => Number(f.raw('SELECT count(*) AS n FROM fin_ledger').rows[0].n);
        const promo = (db, note) => sStore.appendLedger(db, { legacySeed: true, userId: 'usr_01', amountCents: 100, type: 'admin_adjustment', note });
        process.env.FINANCE_DB_TIMEOUT_MS = '1500';
        let f = fresh();
        let db = sStore.loadDb();
        assert.equal(f.init(db), 'in sync');
        await locker.connect();

        // 1. The commit is stuck behind a lock: it is ended, did not commit, and the save fails cleanly.
        await locker.query('BEGIN'); await locker.query('SELECT * FROM fin_chain_heads FOR UPDATE');
        const before = db.ledger.length;
        promo(db, 'stuck');
        assert.throws(() => f.commit(db), (e) => e.code === 'FINANCE_DB' && e.pg === 'TIMEOUT', 'a commit without an answer fails');
        await locker.query('ROLLBACK');
        assert.equal(dbCount(f), before, 'nothing reached the database');
        assert.equal(f.status().ok, true, 'and money is not paused: the outcome is known');
        db.ledger.pop();
        promo(db, 'after the lock');
        assert.ok(f.commit(db).ok, 'the next save works');
        assert.equal(dbCount(f), db.ledger.length, 'database and memory agree');
        f.stop();

        // 2. The commit happened but its answer came too late: the save goes ahead, nothing is lost.
        process.env.FINANCE_DB_TEST_COMMIT_DELAY_MS = '3000';
        f = fresh(); db = sStore.loadDb(); db.ledger = db.ledger.slice(0, dbCount(f));
        assert.equal(f.init(db), 'in sync');
        promo(db, 'late answer');
        const late = f.commit(db);
        assert.ok(late && late.late, 'a commit confirmed by its receipt counts as saved');
        assert.equal(dbCount(f), db.ledger.length, 'database and memory agree');
        assert.equal(f.status().ok, true);

        // 3. The commit happened, the answer was lost and the database cannot be asked: money pauses,
        //    the question is kept on disk, and the retry restores the entries from the database.
        process.env.FINANCE_DB_TEST_OUTCOME_FAIL = '1';
        const kept = db.ledger.length;
        promo(db, 'unconfirmed');
        assert.throws(() => f.commit(db), (e) => e.code === 'FINANCE_DB', 'an unconfirmed change is not acknowledged');
        assert.equal(f.status().ok, false, 'money is paused');
        assert.ok(fs.existsSync(pendingFile), 'the open question is kept on disk');
        db.ledger.length = kept; // the request's changes were thrown away, as saveDb does
        promo(db, 'while paused');
        assert.throws(() => f.commit(db), (e) => e.code === 'FINANCE_DB', 'later money changes wait');
        db.ledger.length = kept;
        delete process.env.FINANCE_DB_TEST_OUTCOME_FAIL; delete process.env.FINANCE_DB_TEST_COMMIT_DELAY_MS;
        assert.equal(f.retry(db), 'recovered 1 entries from the finance database', 'the retry finds the commit and restores it');
        assert.equal(f.status().ok, true);
        assert.ok(!fs.existsSync(pendingFile), 'the question is answered');
        assert.equal(db.ledger.length, dbCount(f), 'memory has what the database has');
        assert.equal(db.ledger.at(-1).note, 'unconfirmed');
        assert.ok((db.securityEvents || []).some((e) => e.type === 'finance_late_commit' && e.severity === 'critical'), 'the owner is told to check it');

        // 4. Not committed and the database cannot be asked: after the retry, nothing was saved.
        process.env.FINANCE_DB_TEST_OUTCOME_FAIL = '1';
        await locker.query('BEGIN'); await locker.query('SELECT * FROM fin_chain_heads FOR UPDATE');
        const n4 = db.ledger.length;
        promo(db, 'never committed');
        assert.throws(() => f.commit(db), (e) => e.code === 'FINANCE_DB');
        db.ledger.length = n4;
        delete process.env.FINANCE_DB_TEST_OUTCOME_FAIL;
        assert.equal(f.retry(db), 'in sync', 'the stuck backend is ended and the change is known not to have happened');
        await locker.query('ROLLBACK');
        assert.equal(dbCount(f), n4, 'nothing reached the database');
        assert.ok(!fs.existsSync(pendingFile));
        f.stop();
      } finally {
        delete process.env.FINANCE_DB_TEST_OUTCOME_FAIL; delete process.env.FINANCE_DB_TEST_COMMIT_DELAY_MS; delete process.env.FINANCE_DB_TIMEOUT_MS;
        try { await locker.end(); } catch {}
        fs.rmSync(sandbox, { recursive: true, force: true });
      }
    },
    unavailable() {
      process.env.FINANCE_DATABASE_URL = 'postgresql://tb@' + encodeURIComponent(path.join(process.env.PG_SMOKE_ROOT, 'nowhere')) + ':1/none';
      const off = freshStore();
      const db = sampleDb();
      assert.ok(/^failed/.test(off.init(db)), 'start-up reports the problem');
      assert.ok(off.integrityIssues(db).some((i) => i.key === 'finance_db_unavailable' && i.severity === 'critical'));
      db.users[0].displayName = 'Chat and settings still save';
      assert.equal(off.commit(db), null);
      store.appendLedger(db, { legacySeed: true, userId: 'usr_01', amountCents: 100, type: 'admin_adjustment', note: 'x' });
      assert.throws(() => off.commit(db), (e) => e.code === 'FINANCE_DB', 'a money change is refused');
      off.stop();
    },

    raceSeed() {
      fs.writeFileSync(process.env.RACE_SEED, JSON.stringify(sampleDb()));
    },
    raceSpend() {
      const db = JSON.parse(fs.readFileSync(process.env.RACE_SEED, 'utf8'));
      const r = fsx.init(db);
      if (!/in sync/.test(r)) throw new Error('init: ' + r);
      finance.debit(db, { userId: 'usr_03', amountCents: 2000, type: 'shop_purchase', note: 'race ' + process.env.RACE_ID });
      process.stdout.write('ready\n');
      const wait = new Int32Array(new SharedArrayBuffer(4));
      while (!fs.existsSync(process.env.RACE_BARRIER)) Atomics.wait(wait, 0, 0, 5);
      let out;
      try { fsx.commit(db); out = { ok: true }; } catch (e) { out = { ok: false, error: e.message }; }
      process.stdout.write(JSON.stringify(out) + '\n');
    },
    // An automatic USDT payout (lib/autoPayout.js) with the real payout signer process and the local
    // chain stand-in, every save committed to PostgreSQL: the withdrawal, its journal entries and
    // its automatic payout record pass the database's rules, and a second booking is refused.
    async autoPayout() {
      const SIGNER_DIR = path.join(APP, '..', 'privatefrontier-signer');
      if (!fs.existsSync(path.join(SIGNER_DIR, 'node_modules', '@noble', 'curves'))) {
        if (process.env.CI || process.env.FINANCE_PG_REQUIRED === '1') throw new Error('the payout signer\'s packages are not installed (cd privatefrontier-signer && npm install)');
        console.log('  autoPayout: skipped (the payout signer\'s packages are not installed)'); return;
      }
      const H = require(path.join(SIGNER_DIR, 'test', 'helpers', 'harness'));
      const { secp256k1 } = require(path.join(SIGNER_DIR, 'node_modules', '@noble', 'curves', 'secp256k1'));
      const w = await H.world({ chains: ['eth'], over: { SIGNER_SANCTIONS_MAX_AGE_HOURS: '168' } });
      const signer = await H.spawnSigner(w.env);
      try {
        const HOT = (await H.call(signer.base, w.secret, 'GET', '/v1/health')).json.wallets;
        w.ethereum.fundEth(HOT.eth, 10n ** 18n); w.ethereum.mint(HOT.eth, 100000000n);
        Object.assign(process.env, { TOKENBLOX_SANDBOX: '1', PF_QUIET_SECURITY_LOG: '1', SANCTIONS_CACHE_FILE: path.join(process.env.PG_SMOKE_ROOT, 'sanctions-' + process.pid + '.json'), AUTO_PAYOUTS: '1', AUTO_PAYOUT_NETWORK: 'regtest', SIGNER_URL: signer.base, SIGNER_API_SECRET: w.secret, AUTO_PAYOUT_ETH_RPC_URL: w.net.url + '/eth', AUTO_PAYOUT_ETH_RPC_URL_2: w.net.url + '/eth2', AUTO_PAYOUT_ETH_CHAIN_ID: '31337', AUTO_PAYOUT_USDT_CONTRACT: w.ethereum.contract, AUTO_PAYOUT_ETH_ADDRESS: HOT.eth, AUTO_PAYOUT_PRICE_TEST_BASE: w.net.url + '/price', SANCTIONS_LIST_URL: w.net.url + '/sanctions.csv' });
        const ap = require('../lib/autoPayout'), terms = require('../lib/terms');
        assert.equal(ap.setupProblem(), '');
        const db = baseDb();
        db.settings.countries = { byCountry: { US: { withdrawal: true } }, unknownSite: true };
        for (const u of db.users) { u.residency = { code: 'US', setAt: new Date(Date.now() - 60 * 86400000).toISOString() }; u.connections = { roblox: { connected: true, userId: '7' + u.id.slice(-2), username: u.username + 'RBX' } }; terms.accept(db, u, 'withdrawals', null); }
        assert.equal(fsx.init(db), 'in sync');
        const step = (what) => { try { fsx.commit(db); } catch (e) { throw new Error(what + ': ' + e.message); } assert.deepEqual(fsx.integrityIssues(db), [], what); };
        journal.post(db, { kind: 'test_setup', idemKey: 'test:autopayout', refs: {}, lines: [{ account: 'provider:testpay:settled', currency: 'USD', amount: 50000 }, { account: 'player:usr_01:cash:available', currency: 'USD', amount: -5000 }, { account: 'equity:owner_capital', currency: 'USD', amount: -45000 }] });
        step('Real Money for the player');
        const alpha = require(path.join(SIGNER_DIR, 'src', 'eth')).addressOf(Buffer.from(secp256k1.getPublicKey(secp256k1.utils.randomPrivateKey(), true)));
        assert.ok(cash.setPayoutDestination(db, db.users[0], { provider: 'manual_usdt', label: 'USDT', account: alpha }).ok);
        const wd = cash.requestWithdrawal(db, db.users[0], 2000, { requestKey: 'k_pg_auto' }).withdrawal;
        assert.equal(wd.status, 'approved'); step('withdrawal approved by the existing rules');
        assert.ok(ap.switchOn(db, db.users.find((u) => u.id === 'usr_09'), 'PostgreSQL automatic payout test').ok); step('switched on');
        let clock = Date.now(); const saves = [];
        const run = () => ap.run(() => db, (d) => { fsx.commit(d); saves.push(d.finance.withdrawals[0].status); }, { nowMs: clock, signerTestNow: clock, forceBalances: true });
        await run();
        assert.equal(wd.status, 'processing', 'signed and broadcast; the money is in payout:in_flight');
        assert.ok(saves.includes('processing'));
        w.ethereum.mine(12); clock += 60000; await run();
        assert.equal(wd.status, 'completed', 'paid after 12 confirmations');
        assert.deepEqual(fsx.integrityIssues(db), [], 'PostgreSQL agrees with the website after the payout');
        const stored = rawOk(fsx, "SELECT data FROM fin_records WHERE kind = 'withdrawals' AND id = $1", [wd.id])[0].data;
        assert.equal(stored.status, 'completed'); assert.equal(stored.autoPayout.state, 'paid'); assert.equal(stored.payoutRef, wd.autoPayout.txid);
        assert.ok(Number(rawOk(fsx, "SELECT count(*) AS n FROM fin_journal WHERE raw->>'idemKey' LIKE $1", ['wdr:' + wd.id + ':%'])[0].n) >= 2, 'the payout\'s journal entries are in PostgreSQL');
        assert.equal(journal.balance(db, 'payout:in_flight'), 0);
        // Booking the same payout again is refused (idempotency key), on the website and in PostgreSQL.
        const again = cash.applyPayoutResult(db, wd, 'paid', 'auto', { payoutRef: wd.autoPayout.txid });
        assert.equal(again.noop, true, 'a second booking changes nothing: ' + JSON.stringify(again));
        const dupe = fsx.raw("INSERT INTO fin_records (kind, id, data) VALUES ('withdrawals', 'wd_dupe', $1)", [{ userId: 'usr_01', requestKey: 'k_pg_auto' }]);
        assert.ok(dupe.error, 'PostgreSQL refuses a second withdrawal with the same request key');
        step('nothing booked twice');
        console.log('  autoPayout: an automatic USDT payout committed to PostgreSQL at every step (' + saves.length + ' saves)');
      } finally { await signer.stop(); w.net.server.close(); }
    },
    raceCheck() {
      // Whatever was imported first, the purchased Tokens were spent exactly once.
      const fresh = fsx;
      const db = JSON.parse(fs.readFileSync(process.env.RACE_SEED, 'utf8'));
      assert.ok(/in sync|recovered/.test(fresh.init(db)));
      if (process.env.RACE_IMPORT_ONLY) return;
      assert.equal(finance.poolBalances(db, 'usr_03').funded, 0);
      assert.equal(db.ledger.filter((e) => e.type === 'shop_purchase').length, 1, 'only one spend reached the database');
    }
  };
  if (!S[name]) throw new Error('unknown scenario ' + name);
  await S[name]();
  try { fsx.stop(); } catch {}
  void store; void payments;
}

if (process.argv[2] === '--child') runChild(process.argv[3]).catch((e) => { console.error(e); process.exit(1); });
else parent().catch((e) => { console.error(e); process.exit(1); });
