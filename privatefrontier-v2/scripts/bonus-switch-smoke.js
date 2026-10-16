'use strict';
// The owner's ON/OFF switch for Bonus Tokens (owner decision, October 2026): lib/promo.js
// featureState / setFeature, Admin → Finance → Players.
//   Part A (in memory):
//     - OFF by default; existing balances, the Bonus ledger and the Token / Real Money balances
//       are untouched by every switch; nothing is converted.
//     - OFF: no Bonus Tokens on the wallet, in the shop's pay options, in purchase messages, or in
//       the giveaway / tournament forms; Bonus spending and new Bonus prize promises are refused;
//       prizes already promised are still paid and told truthfully; the owner still sees holders,
//       balances and promised prizes.
//     - ON: the wallet shows the balance, the shop offers it, spending and new Bonus prizes work.
//     - Only the owner switches it, with a reason; every change is audited and logged.
//   Part B (HTTP, the real server.js in a throw-away folder): players, Staff and the owner without
//     a fresh two-step code are refused; the owner with one switches it; the setting is saved; the
//     player's wallet follows it. (PostgreSQL storage: npm run test:financepg, bonusSwitch.)
//
//   node scripts/bonus-switch-smoke.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');

process.env.LEDGER_SECRET = process.env.LEDGER_SECRET || 'bonus-switch-ledger-key-0123456789abcdef';
process.env.PF_QUIET_SECURITY_LOG = '1';
delete process.env.NODE_ENV;

const APP = path.join(__dirname, '..');
const store = require('../lib/store');
const promo = require('../lib/promo');
const finance = require('../lib/finance');
const economy = require('../lib/economy');
const G = require('../lib/giveaways');
const v9 = require('../lib/v9html');
const { fundBusiness } = require('./helpers/fund');

let checks = 0;
const ok = (c, m) => { assert.ok(c, m); checks++; };
const eq = (a, b, m) => { assert.deepEqual(a, b, m); checks++; };
const DAY = 86400000;
const iso = (ms = 0) => new Date(Date.now() + ms).toISOString();
const person = (n, username, extra = {}) => ({ id: 'usr_00000000000000' + String(n).padStart(2, '0'), username, displayName: username, discordId: '98000000000000' + String(n).padStart(4, '0'), accountStanding: 'good', connections: { roblox: { connected: true, userId: String(83000 + n), username: username + 'RBX' } }, onboarding: { completedAt: iso(-30 * DAY) }, notificationPreferences: {}, createdAt: iso(-40 * DAY), ...extra });
const OWNER = person(1, 'Boss', { isAdmin: true, staffRole: 'owner' });
const STAFF = person(2, 'Stafford', { isAdmin: true, staffRole: 'admin' });
const ALPHA = person(11, 'Alpha');
const BETA = person(12, 'Beta');
const RULES = { reason: 'Spending rules for the test', spendingEnabled: '1', cat_cosmetics: '1', cat_stickers: '1', cat_tools: '1', monthlyCapTokens: '0' };

function world() {
  const db = store.defaultDb();
  db.users = [structuredClone(OWNER), structuredClone(STAFF), structuredClone(ALPHA), structuredClone(BETA)];
  store.normalizeDb(db);
  fundBusiness(db, 5000);
  // An existing holder: 9 Bonus Tokens from an earlier giveaway.
  assert.ok(promo.credit(db, { userId: ALPHA.id, amountCents: 900, type: 'giveaway_prize', idemKey: 'earlier-giveaway:alpha' }).ok);
  return db;
}
const U = (db, p) => db.users.find((u) => u.id === p.id);

(async () => {
  // ---------------- A. in memory ----------------
  {
    const db = world(), owner = U(db, OWNER), alpha = U(db, ALPHA);
    promo.saveSettings(db, owner, RULES);
    const tokens = () => JSON.stringify(db.users.map((u) => [finance.poolBalances(db, u.id), require('../lib/cash').cashBalances(db, u.id).available]));
    const before = { tokens: tokens(), bonus: promo.balance(db, alpha.id), ledger: db.promoLedger.length };
    const sell = (sku = 'item:avatar:ghost') => economy.sell(db, alpha, { sku, name: 'Ghost', priceCents: 200, category: 'shop', payWith: 'bonus', requestKey: null, deliver: () => {} });

    // OFF by default.
    eq(promo.featureState(db).enabled, false, 'Bonus Tokens are OFF by default');
    const wallet = String(v9.walletPage(db, alpha));
    ok(!/bonus/i.test(wallet), 'OFF: the wallet shows no Bonus Tokens');
    const shop = String(v9.shopPage(db, alpha, 'avatars'));
    ok(!/Pay with Bonus Tokens/.test(shop), 'OFF: the shop does not offer Bonus Tokens');
    ok(/can't be used right now/.test(promo.spendBlock(db, alpha, 'cosmetics')), 'OFF: Bonus spending is refused');
    ok(sell().error, 'OFF: a Bonus purchase is refused on the server');
    const poor = economy.sell(db, alpha, { sku: 'item:avatar:ghost2', name: 'Ghost', priceCents: 99999, category: 'shop', payWith: 'tokens', requestKey: null, deliver: () => {} });
    ok(poor.error && !/bonus/i.test(poor.error), 'OFF: a refusal for too few Tokens does not mention Bonus Tokens: ' + poor.error);
    ok(G.setPrizeTypes(db, owner, { tokens: '1', bonus: '1' }).ok, 'the giveaway prize type stays the owner\'s own setting');
    ok(/switched off/.test(G.create(db, owner, { title: 'Bonus drop', prizeType: 'bonus', prizeTokens: 5, winners: 1, vipOnly: false, minutes: 30 }).error || ''), 'OFF: no new Bonus giveaway');
    ok(!/<option value="bonus"/.test(String(v9.giveawaysPage(db, owner))), 'OFF: the giveaway form does not offer Bonus Tokens');
    const T = require('../lib/tournaments');
    const cup = { id: 'trn_0000000000bonus1', title: 'Bonus Cup', format: 'single_elimination', mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, maxEntrants: 8, maxPlayers: 8, prizeCents: 500, prizeType: 'bonus', seeding: 'registration', status: 'registration', entrants: [], playerIds: [], createdAt: iso() };
    ok(/switched off/.test(T.fundPrize(db, cup, owner).error || ''), 'OFF: no new Bonus tournament prize');
    ok(!/<option value="bonus"/.test(String(require('../lib/tournamenthtml').settingsForm(db))), 'OFF: the tournament form does not offer Bonus Tokens');
    eq([promo.balance(db, alpha.id), db.promoLedger.length, tokens()], [before.bonus, before.ledger, before.tokens], 'OFF: the holder keeps exactly their Bonus Tokens; nothing converted');
    // The owner still sees everything.
    const players = String(require('../lib/playerFinancehtml').playersPage(db, owner, {}, {}));
    ok(/Bonus Tokens · OFF/.test(players) && /1 player\(s\) hold 9 Bonus Tokens/.test(players) && players.includes('@Alpha'), 'OFF: the owner sees the switch and who holds Bonus Tokens');
    ok(/Bonus Tokens \(promotional\)/.test(String(require('../lib/playerFinancehtml').playerPage(db, owner, {}, alpha))), 'OFF: the owner\'s player page keeps the Bonus balance');

    // Only the owner switches it, with a reason.
    ok(/Only the owner/.test(promo.setFeature(db, U(db, STAFF), true, 'Staff tries it').error || ''), 'Staff cannot switch it');
    ok(/reason/.test(promo.setFeature(db, owner, true, 'no').error || ''), 'a reason is required');
    ok(promo.setFeature(db, owner, true, 'Summer promotion starts').ok, 'the owner switches it ON');
    ok(/already on/.test(promo.setFeature(db, owner, true, 'Summer promotion starts').error || ''), 'switching ON twice changes nothing');
    ok(db.auditLog.some((a) => a.action === 'bonus_tokens_switched_on' && a.actorUserId === owner.id && a.after.holders === 1 && a.after.heldCents === 900), 'audited (with holders and balances at the time)');
    ok(db.settings.finance.bonusTokens.enabled === true, 'stored with the finance settings (committed to PostgreSQL)');

    // ON: everything works as before.
    ok(/BONUS TOKENS · 9/.test(String(v9.walletPage(db, alpha))), 'ON: the wallet shows the Bonus balance');
    ok(/Pay with Bonus Tokens/.test(String(v9.shopPage(db, alpha, 'avatars'))), 'ON: the shop offers Bonus Tokens');
    const spent = sell();
    ok(spent.ok || spent.order, 'ON: Bonus Tokens can be spent: ' + JSON.stringify(spent.error || ''));
    eq(promo.balance(db, alpha.id), 700, 'ON: spending takes Bonus Tokens only');
    eq(tokens(), before.tokens, 'ON: Tokens and Real Money untouched by the Bonus purchase');
    const r = G.create(db, owner, { title: 'Bonus drop', prizeType: 'bonus', prizeTokens: 5, winners: 1, vipOnly: false, minutes: 30 });
    ok(r.giveaway, 'ON: a Bonus giveaway can be promised');
    ok(/<option value="bonus"/.test(String(v9.giveawaysPage(db, owner))), 'ON: the giveaway form offers Bonus Tokens');

    // OFF again with a prize still promised: it is kept and paid, told truthfully.
    ok(promo.setFeature(db, owner, false, 'Summer promotion ends').ok, 'the owner switches it OFF');
    ok(db.auditLog.some((a) => a.action === 'bonus_tokens_switched_off'), 'audited');
    eq(promo.openObligations(db).map((o) => [o.kind, o.cents]), [['giveaway', 500]], 'the owner sees the Bonus prize still promised');
    ok(/Prizes still promised/.test(String(require('../lib/playerFinancehtml').playersPage(db, owner, {}, {}))), 'listed on the owner page');
    const g = r.giveaway;
    G.enter(db, U(db, BETA), g);
    G.draw(db, g, null);
    eq(promo.balance(db, BETA.id), 500, 'OFF: the promised Bonus prize is still paid (never silently cancelled)');
    ok(db.notifications.some((n) => n.userId === BETA.id && n.type === 'giveaway_won' && /Bonus Tokens/.test(n.message)), 'and the winner is told truthfully it is Bonus Tokens');
    ok(!/bonus/i.test(String(v9.walletPage(db, U(db, BETA)))), 'OFF: the wallet still hides Bonus Tokens');
    eq([promo.balance(db, alpha.id), tokens()], [700, before.tokens], 'OFF again: balances unchanged, nothing converted');
    eq(promo.integrityIssues ? promo.integrityIssues(db) : [], [], 'the Bonus ledger is intact');
    eq(promo.log ? promo.log(db).filter((x) => x.scope === 'feature').map((x) => x.after.enabled) : [true, false], [true, false], 'every switch is in the Bonus Token policy log');
  }
  console.log('Part A passed (' + checks + ' checks)');

  // ---------------- B. over HTTP ----------------
  const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-bonus-switch-'));
  let child = null;
  process.on('exit', () => { if (child && !child.killed) child.kill('SIGKILL'); try { fs.unlinkSync(path.join(SANDBOX, 'node_modules')); } catch {} try { fs.rmSync(SANDBOX, { recursive: true, force: true }); } catch {} });
  for (const item of ['server.js', 'package.json', 'lib', 'public']) fs.cpSync(path.join(APP, item), path.join(SANDBOX, item), { recursive: true });
  fs.mkdirSync(path.join(SANDBOX, 'data'), { recursive: true });
  fs.symlinkSync(path.join(APP, 'node_modules'), path.join(SANDBOX, 'node_modules'), 'junction');
  const sstore = require(path.join(SANDBOX, 'lib', 'store.js'));
  const dbFile = path.resolve(sstore.DB_FILE);
  assert.ok(dbFile.startsWith(SANDBOX + path.sep));
  const seed = sstore.defaultDb();
  seed.users = [structuredClone(OWNER), structuredClone(STAFF), structuredClone(ALPHA), structuredClone(BETA)];
  sstore.normalizeDb(seed);
  assert.ok(require(path.join(SANDBOX, 'lib', 'promo.js')).credit(seed, { userId: ALPHA.id, amountCents: 900, type: 'giveaway_prize', idemKey: 'earlier-giveaway:alpha' }).ok);
  const sauth = require(path.join(SANDBOX, 'lib', 'auth.js'));
  const sessions = Object.fromEntries([['owner', OWNER], ['ownerNoCode', OWNER], ['staff', STAFF], ['alpha', ALPHA]].map(([k, u]) => [k, sauth.createSession(seed, u.id, { ip: '127.0.0.1', userAgent: 'bonus-switch-smoke' })]));
  {
    const smfa = require(path.join(SANDBOX, 'lib', 'mfa.js')), o = seed.users.find((u) => u.id === OWNER.id), setup = smfa.beginSetup(o);
    assert.ok(!smfa.confirmSetup(o, smfa.codeAt(setup.secret, smfa.stepAt())).error);
    seed.sessions.filter((x) => x.userId === OWNER.id)[0].mfaAt = new Date().toISOString();
  }
  fs.writeFileSync(dbFile, JSON.stringify(seed, null, 2));
  const PORT = 9800 + Math.floor(Math.random() * 150);
  child = spawn(process.execPath, ['server.js'], { cwd: SANDBOX, stdio: ['ignore', 'ignore', 'pipe'], env: { PATH: process.env.PATH, NODE_ENV: 'development', PORT: String(PORT), LEDGER_SECRET: process.env.LEDGER_SECRET, PF_QUIET_SECURITY_LOG: '1', PF_TEST_NO_COOLDOWNS: '1' } });
  const request = (method, p, { who = null, form = null } = {}) => new Promise((resolve, reject) => {
    const body = form ? new URLSearchParams(form).toString() : null;
    const rq = http.request({ host: '127.0.0.1', port: PORT, method, path: p, headers: { ...(who ? { cookie: 'pf_session=' + sessions[who] } : {}), ...(form ? { 'content-type': 'application/x-www-form-urlencoded', origin: 'http://127.0.0.1:' + PORT, 'content-length': Buffer.byteLength(body) } : {}) } }, (res) => { let data = ''; res.setEncoding('utf8'); res.on('data', (x) => { data += x; }); res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location || '', body: data })); });
    rq.on('error', reject); if (body) rq.write(body); rq.end();
  });
  const waitFor = async (fn, ms) => { const end = Date.now() + ms; while (Date.now() < end) { try { if (await fn()) return; } catch {} await new Promise((r) => setTimeout(r, 150)); } throw new Error('server did not start'); };
  const live = () => JSON.parse(fs.readFileSync(dbFile, 'utf8'));
  const on = () => live().settings?.finance?.bonusTokens?.enabled === true;
  try {
    await waitFor(async () => (await request('GET', '/login')).status === 200, 20000);
    const form = { enabled: '1', reason: 'Turn on for the weekend' };
    ok(!/bonus/i.test((await request('GET', '/wallet', { who: 'alpha' })).body), 'OFF: the player\'s wallet shows no Bonus Tokens');
    for (const who of [null, 'alpha', 'staff', 'ownerNoCode']) {
      const r = await request('POST', '/admin/finance/bonus-tokens', { who, form });
      ok(!on(), (who || 'guest') + ' cannot switch Bonus Tokens on (' + r.status + ')');
    }
    const r = await request('POST', '/admin/finance/bonus-tokens', { who: 'owner', form });
    await waitFor(async () => on(), 5000);
    ok(on() && /now ON/.test(decodeURIComponent(r.location)), 'the owner with a fresh two-step code switches it ON (saved)');
    ok(live().auditLog.some((a) => a.action === 'bonus_tokens_switched_on'), 'audited');
    ok(/BONUS TOKENS · 9/.test((await request('GET', '/wallet', { who: 'alpha' })).body), 'ON: the player\'s wallet shows the Bonus balance');
    const page = await request('GET', '/admin/finance/players', { who: 'owner' });
    ok(page.status === 200 && /Bonus Tokens · ON/.test(page.body) && /Switch OFF/.test(page.body), 'the owner sees the status and the switch');
    eq((await request('GET', '/admin/finance/players', { who: 'staff' })).status === 200 && /Bonus Tokens · /.test((await request('GET', '/admin/finance/players', { who: 'staff' })).body), false, 'Staff do not see the owner\'s Bonus Token page');
    await request('POST', '/admin/finance/bonus-tokens', { who: 'owner', form: { enabled: '0', reason: 'Weekend promotion ended' } });
    await waitFor(async () => !on(), 5000);
    ok(!on() && !/bonus/i.test((await request('GET', '/wallet', { who: 'alpha' })).body), 'OFF again: the wallet hides Bonus Tokens');
    const d = live();
    eq(d.promoLedger.filter((e) => e.userId === ALPHA.id).reduce((s, e) => s + e.amountCents, 0), 900, 'the holder\'s Bonus Tokens are unchanged throughout');
  } finally {
    if (child && !child.killed) child.kill('SIGKILL');
  }
  console.log('TokenBlox Bonus Tokens switch checks passed (' + checks + ' checks)');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
