'use strict';
// Piece 11 protection tests: ledger validation and seal, the integrity checker, sessions and
// cookies, client IP trust, the request filter, CSRF origin check, safe links, staff minting
// limits and the CSP helpers. Everything runs in memory; data/ is never touched.
const assert = require('node:assert/strict');
const crypto = require('crypto');
process.env.LEDGER_SECRET = 'security-smoke-' + crypto.randomBytes(8).toString('hex');
process.env.PF_QUIET_SECURITY_LOG = '1';

const store = require('../lib/store');
const security = require('../lib/security');
const auth = require('../lib/auth');
const csp = require('../lib/csp');
const roles = require('../lib/roles');
const { _test } = require('../lib/v9');

const { appendLedger, normalizeDb, defaultDb, userBalance } = store;

function makeDb() {
  const db = defaultDb();
  const iso = new Date().toISOString();
  db.users.push(
    { id: 'usr_a1', username: 'Owner1', isAdmin: true, staffRole: 'owner', discordId: '100000000000000001', createdAt: iso },
    { id: 'usr_a2', username: 'Mod1', isAdmin: true, staffRole: 'mod', discordId: '100000000000000002', createdAt: iso, knownIps: ['203.0.113.9'] },
    { id: 'usr_p1', username: 'PlayerOne', discordId: '100000000000000003', createdAt: iso, knownIps: ['198.51.100.4'] },
    { id: 'usr_p2', username: 'PlayerTwo', discordId: '100000000000000004', createdAt: iso }
  );
  const out = normalizeDb(db);
  for (const u of out.users) appendLedger(out, { userId: u.id, amountCents: 10000, type: 'test_credit', note: 'Seed' });
  return out;
}

(function ledgerRefusesBadAmounts() {
  const db = makeDb();
  for (const bad of [NaN, Infinity, 1.5, 1e12, '12abc']) assert.throws(() => appendLedger(db, { userId: 'usr_p1', amountCents: bad, type: 'test_credit' }), /invalid amount/, 'refuses ' + bad);
  assert.throws(() => appendLedger(db, { userId: 'usr_ghost', amountCents: 100, type: 'test_credit' }), /unknown player/);
  assert.throws(() => appendLedger(db, { userId: 'usr_p1', amountCents: 100, type: '' }), /without a type/);
  assert.equal(userBalance(db, 'usr_p1'), 10000, 'refused entries leave no trace');
})();

(function ledgerSealCatchesHandEdits() {
  const db = makeDb();
  appendLedger(db, { userId: 'usr_p1', amountCents: -500, type: 'match_lock', matchId: 'mat_x' });
  assert.ok(security.verifyLedger(db).ok, 'a ledger written by TokenBlox checks out');
  const copy = JSON.parse(JSON.stringify(db));
  copy.ledger[1].amountCents = 999999;
  assert.equal(security.verifyLedger(copy).ok, false, 'a changed amount is caught');
  const added = JSON.parse(JSON.stringify(db));
  added.ledger.push({ ...added.ledger[0], id: 'txn_fake', seal: undefined });
  assert.equal(security.verifyLedger(added).ok, false, 'an entry added by hand is caught');
  const forged = JSON.parse(JSON.stringify(db));
  forged.ledger.push({ ...forged.ledger[0], id: 'txn_forged', seal: 'f'.repeat(32) });
  assert.equal(security.verifyLedger(forged).ok, false, 'a made-up seal is caught');
  const removed = JSON.parse(JSON.stringify(db));
  removed.ledger.splice(1, 1);
  assert.equal(security.verifyLedger(removed).ok, false, 'a deleted entry is caught');
})();

(function tamperingPausesTokenActions() {
  const db = makeDb();
  db.ledger[0].amountCents = 5000000;
  assert.ok(security.runIntegrity(db));
  assert.equal(db.settings.maintenance.transactions, true, 'Token transactions paused');
  assert.equal(db.settings.maintenance.shop, true, 'Shop paused');
  assert.ok(db.securityEvents.some((e) => e.type === 'ledger_tampered' && e.severity === 'critical'));
  assert.ok(db.notifications.some((n) => n.userId === 'usr_a1' && n.type === 'security_alert'), 'the owner is alerted');
  assert.equal(security.runIntegrity(db), false, 'a known problem is reported once');
  const optOut = makeDb();
  optOut.settings.security.autoPauseOnTamper = false;
  optOut.ledger[0].amountCents = 1;
  security.runIntegrity(optOut);
  assert.equal(optOut.settings.maintenance.transactions, false, 'the owner can switch the auto pause off');
})();

(function integrityFindsDuplicatedMoney() {
  const db = makeDb();
  db.matches.push({ id: 'mat_d1', creatorId: 'usr_p1', joinerId: 'usr_p2', creatorPlayerIds: ['usr_p1'], joinerPlayerIds: ['usr_p2'], status: 'settled', entryCents: 500, reports: [{ reporterId: 'usr_p1', winnerId: 'usr_p1' }, { reporterId: 'usr_p1', winnerId: 'usr_p1' }] });
  appendLedger(db, { userId: 'usr_p1', amountCents: -500, type: 'match_lock', matchId: 'mat_d1' });
  appendLedger(db, { userId: 'usr_p2', amountCents: -500, type: 'match_lock', matchId: 'mat_d1' });
  appendLedger(db, { userId: 'usr_p1', amountCents: 900, type: 'match_prize', matchId: 'mat_d1' });
  appendLedger(db, { userId: 'usr_p1', amountCents: 900, type: 'match_prize', matchId: 'mat_d1' });
  appendLedger(db, { userId: 'usr_a2', amountCents: -500, type: 'match_lock', matchId: 'mat_d1' });
  db.giftCards.push({ id: 'gft_1', maxRedemptions: 1, redemptions: [{ userId: 'usr_p1' }, { userId: 'usr_p1' }] });
  db.giveaways.push({ id: 'gvw_1', title: 'Test', winnerIds: ['usr_p2'], status: 'ended' });
  appendLedger(db, { userId: 'usr_p1', amountCents: 300, type: 'giveaway_prize', giveawayId: 'gvw_1' });
  appendLedger(db, { userId: 'usr_p1', amountCents: -100, type: 'tip_sent', tipId: 'tip_1' });
  appendLedger(db, { userId: 'usr_p2', amountCents: 400, type: 'tip_received', tipId: 'tip_1' });
  const keys = security.integrityCheck(db).map((i) => i.key.split(':')[0]);
  for (const k of ['double_prize', 'overpaid', 'double_report', 'orphan_lock', 'gift_overused', 'gift_double_redeem', 'giveaway_not_winner', 'tip_overpaid']) assert.ok(keys.includes(k), 'finds ' + k);
  assert.ok(!keys.includes('ledger_tampered'), 'every entry was written properly');
  assert.deepEqual(security.integrityCheck(makeDb()), [], 'a clean database has no findings');
})();

(function refundReturnsWhatIsHeld() {
  const db = makeDb();
  const m = { id: 'mat_r1', creatorId: 'usr_p1', joinerId: 'usr_p2', creatorPlayerIds: ['usr_p1'], joinerPlayerIds: ['usr_p2'], status: 'active', entryCents: 500, events: [] };
  db.matches.push(m);
  appendLedger(db, { userId: 'usr_p1', amountCents: -500, type: 'match_lock', matchId: m.id });
  appendLedger(db, { userId: 'usr_p2', amountCents: -500, type: 'match_lock', matchId: m.id });
  appendLedger(db, { userId: 'usr_p2', amountCents: -500, type: 'match_lock', matchId: m.id }); // a doubled lock from the old race
  _test.refund(db, m, 'Test refund');
  assert.equal(userBalance(db, 'usr_p1'), 10000);
  assert.equal(userBalance(db, 'usr_p2'), 10000, 'everything held is returned, never more');
  assert.equal(_test.refund(db, m, 'Again'), false, 'a refunded match is not refunded twice');
})();

(function sessionsAreHashedAndExpire() {
  const db = makeDb();
  const token = auth.createSession(db, 'usr_p1', { ip: '198.51.100.4' });
  assert.ok(!JSON.stringify(db.sessions).includes(token), 'the cookie value is not stored');
  assert.equal(auth.getSessionUser(db, token).id, 'usr_p1');
  assert.equal(auth.getSessionUser(db, token + 'x'), null);
  const staffToken = auth.createSession(db, 'usr_a2', {});
  db.sessions.find((s) => s.userId === 'usr_a2').lastSeenAt = new Date(Date.now() - 13 * 3600000).toISOString();
  assert.equal(auth.getSessionUser(db, staffToken), null, 'staff sessions end after 12 quiet hours');
  for (let i = 0; i < 12; i++) auth.createSession(db, 'usr_p2', {});
  assert.equal(db.sessions.filter((s) => s.userId === 'usr_p2').length, 10, 'at most 10 sessions per player');
  const legacy = makeDb();
  legacy.sessions.push({ id: 'ses_old', token: 'legacy-token', userId: 'usr_p1', expiresAt: new Date(Date.now() + 86400000).toISOString(), lastSeenAt: new Date().toISOString() });
  normalizeDb(legacy);
  assert.ok(!legacy.sessions[0].token && legacy.sessions[0].tokenHash, 'old plain tokens are hashed');
  assert.equal(auth.getSessionUser(legacy, 'legacy-token').id, 'usr_p1', 'and still work');
  auth.destroySession(legacy, 'legacy-token');
  assert.equal(legacy.sessions.length, 0);
})();

(function cookiesNeverCrash() {
  const parse = (cookie) => auth.parseCookies({ headers: { cookie } });
  assert.doesNotThrow(() => parse('pf_session=%E0%A4%A; other=1'));
  assert.equal(parse('pf_session=%E0%A4%A').pf_session, '');
  assert.equal(parse('pf_session=abc; pf_session=planted').pf_session, '', 'a doubled session cookie counts as signed out');
  assert.equal(parse('a=1; b=2').b, '2');
})();

(function clientIpTrustsOnlyProxies() {
  const req = (remote, headers = {}) => ({ socket: { remoteAddress: remote }, headers });
  const prev = process.env.TRUST_PROXY;
  delete process.env.TRUST_PROXY;
  assert.equal(security.clientIp(req('203.0.113.50', { 'x-forwarded-for': '1.2.3.4' })), '203.0.113.50', 'a visitor cannot pick their own address');
  assert.equal(security.clientIp(req('10.0.0.2', { 'x-forwarded-for': '1.2.3.4, 198.51.100.7' })), '198.51.100.7', 'behind a proxy the right-most address is used');
  assert.equal(security.clientIp(req('10.0.0.2', { 'x-forwarded-for': 'not-an-ip' })), '10.0.0.2');
  process.env.TRUST_PROXY = '0';
  assert.equal(security.clientIp(req('10.0.0.2', { 'x-forwarded-for': '198.51.100.7' })), '10.0.0.2');
  process.env.TRUST_PROXY = 'cloudflare';
  assert.equal(security.clientIp(req('127.0.0.1', { 'cf-connecting-ip': '198.51.100.9', 'x-forwarded-for': '1.1.1.1' })), '198.51.100.9');
  if (prev === undefined) delete process.env.TRUST_PROXY; else process.env.TRUST_PROXY = prev;
  assert.equal(security.networkKey('2001:db8:1:2:3:4:5:6'), security.networkKey('2001:db8:1:2:ffff::1'), 'IPv6 compares by /64');
})();

(function requestFilter() {
  const f = (method, url) => security.filterRequest({ method }, url);
  for (const url of ['/wp-login.php', '/.env', '/.git/config', '/data/db.json', '/phpmyadmin/index.php']) assert.ok(f('GET', url), 'blocks ' + url);
  for (const url of ['/x?q=<script>alert(1)</script>', '/x?id=1%20UNION%20SELECT%20password', '/x?a=${jndi:ldap://e}', '/fonts/..%2f..%2fserver.js']) assert.ok(f('GET', url), 'blocks ' + url);
  assert.equal(f('PUT', '/dashboard').status, 405);
  for (const url of ['/dashboard', '/matches?region=EU&q=vortex', '/players/Vortex', '/support/sup_1?msg=Ticket%20sent', '/fonts/rubik-latin.woff2']) assert.equal(f('GET', url), null, 'allows ' + url);
})();

(function csrfOriginCheck() {
  const req = (headers) => ({ headers: { host: 'tokenblox.example', ...headers }, socket: { remoteAddress: '203.0.113.1' } });
  assert.ok(security.sameOriginRequest(req({ origin: 'https://tokenblox.example' })));
  assert.ok(security.sameOriginRequest(req({ referer: 'https://tokenblox.example/wallet' })));
  assert.ok(!security.sameOriginRequest(req({ origin: 'https://evil.example' })));
  assert.ok(!security.sameOriginRequest(req({ origin: 'null' })));
  assert.ok(!security.sameOriginRequest(req({ referer: 'https://tokenblox.example.evil.example/' })));
  assert.ok(security.sameOriginRequest(req({})), 'non-browser clients (no Origin) carry no visitor cookies');
})();

(function safeLinks() {
  for (const ok of ['/matches', '/support/sup_1?msg=x', '/admin/players#p-1']) assert.ok(security.isLocalPath(ok), ok);
  for (const bad of ['//evil.example', '/\\evil.example', 'https://evil.example', 'javascript:alert(1)', '/a b', '']) assert.ok(!security.isLocalPath(bad), bad);
})();

(function staffMintLimit() {
  const db = makeDb();
  db.settings.security.staffDailyMintCents = 100000;
  const mod = db.users.find((u) => u.id === 'usr_a2'), owner = db.users.find((u) => u.id === 'usr_a1');
  assert.equal(security.staffMintCheck(db, mod, 60000), '');
  appendLedger(db, { userId: 'usr_p1', amountCents: 60000, type: 'admin_adjustment', actorUserId: mod.id });
  assert.match(security.staffMintCheck(db, mod, 50000), /daily limit/);
  assert.ok(db.securityEvents.some((e) => e.type === 'staff_mint_limit'));
  db.giftCards.push({ id: 'gft_x', createdByUserId: mod.id, amountCents: 1000, maxRedemptions: 50, createdAt: new Date().toISOString() });
  assert.equal(security.staffMintedCents(db, mod.id), 110000, 'gift cards count by value x uses');
  assert.equal(security.staffMintCheck(db, owner, 10000000), '', 'the owner has no limit');
})();

(function giftCardsCannotBeRedeemedByTheirCreator() {
  const giftCards = require('../lib/giftcards');
  const db = makeDb();
  const mod = db.users.find((u) => u.id === 'usr_a2');
  const card = giftCards.createGiftCards(db, mod, { amountTokens: 5 }).cards[0];
  assert.match(giftCards.redeemGiftCard(db, mod, card.code).error, /you created/);
  assert.ok(giftCards.redeemGiftCard(db, db.users.find((u) => u.id === 'usr_p1'), card.code).ok !== false);
})();

(function ownerFromEnvironmentWins() {
  const db = makeDb();
  db.users.push({ id: 'usr_imp', username: 'owner', isAdmin: true, staffRole: 'owner', discordId: '100000000000000099', createdAt: new Date(0).toISOString() });
  process.env.DISCORD_OWNER_ID = '100000000000000001';
  roles.normalizeRoles(db);
  delete process.env.DISCORD_OWNER_ID;
  assert.equal(db.users.find((u) => u.id === 'usr_a1').staffRole, 'owner');
  assert.equal(db.users.find((u) => u.id === 'usr_imp').staffRole, 'mod', 'an account that took the owner role loses it');
})();

(function cspHelpers() {
  const html = `<script nonce="${csp.CSP_MARK}">x()</script><p>&lt;script nonce="pfcsp"&gt;</p>`;
  const out = csp.applyNonce(html, 'abc');
  assert.ok(out.includes('<script nonce="abc">'));
  assert.ok(!out.includes(csp.CSP_MARK));
  assert.match(csp.policy('abc'), /script-src 'self' 'nonce-abc'/);
  assert.match(csp.policy('abc'), /object-src 'none'/);
  assert.equal(csp.jsonForScript('</script><script>'), '"\\u003c/script\\u003e\\u003cscript\\u003e"');
  assert.equal(security.discordAccountCreatedAt('175928847299117063').toISOString(), '2016-04-30T11:18:25.796Z');
})();

console.log('TokenBlox security smoke tests passed');
