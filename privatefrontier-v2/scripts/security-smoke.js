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
  for (const u of out.users) appendLedger(out, { legacySeed: true, userId: u.id, amountCents: 10000, type: 'test_credit', note: 'Seed' });
  return out;
}

(function ledgerRefusesBadAmounts() {
  const db = makeDb();
  for (const bad of [NaN, Infinity, 1.5, 1e12, '12abc']) assert.throws(() => appendLedger(db, { legacySeed: true, userId: 'usr_p1', amountCents: bad, type: 'test_credit' }), /invalid amount/, 'refuses ' + bad);
  assert.throws(() => appendLedger(db, { legacySeed: true, userId: 'usr_ghost', amountCents: 100, type: 'test_credit' }), /unknown player/);
  assert.throws(() => appendLedger(db, { legacySeed: true, userId: 'usr_p1', amountCents: 100, type: '' }), /without a type/);
  assert.equal(userBalance(db, 'usr_p1'), 10000, 'refused entries leave no trace');
})();

(function ledgerSealCatchesHandEdits() {
  const db = makeDb();
  appendLedger(db, { legacySeed: true, userId: 'usr_p1', amountCents: -500, type: 'match_lock', matchId: 'mat_x' });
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
  appendLedger(db, { legacySeed: true, userId: 'usr_p1', amountCents: -500, type: 'match_lock', matchId: 'mat_d1' });
  appendLedger(db, { legacySeed: true, userId: 'usr_p2', amountCents: -500, type: 'match_lock', matchId: 'mat_d1' });
  appendLedger(db, { legacySeed: true, userId: 'usr_p1', amountCents: 900, type: 'match_prize', matchId: 'mat_d1' });
  appendLedger(db, { legacySeed: true, userId: 'usr_p1', amountCents: 900, type: 'match_prize', matchId: 'mat_d1' });
  appendLedger(db, { legacySeed: true, userId: 'usr_a2', amountCents: -500, type: 'match_lock', matchId: 'mat_d1' });
  db.giftCards.push({ id: 'gft_1', maxRedemptions: 1, redemptions: [{ userId: 'usr_p1' }, { userId: 'usr_p1' }] });
  db.giveaways.push({ id: 'gvw_1', title: 'Test', winnerIds: ['usr_p2'], status: 'ended' });
  appendLedger(db, { legacySeed: true, userId: 'usr_p1', amountCents: 300, type: 'giveaway_prize', giveawayId: 'gvw_1' });
  appendLedger(db, { legacySeed: true, userId: 'usr_p1', amountCents: -100, type: 'tip_sent', tipId: 'tip_1' });
  appendLedger(db, { legacySeed: true, userId: 'usr_p2', amountCents: 400, type: 'tip_received', tipId: 'tip_1' });
  const keys = security.integrityCheck(db).map((i) => i.key.split(':')[0]);
  for (const k of ['double_prize', 'overpaid', 'double_report', 'orphan_lock', 'gift_overused', 'gift_double_redeem', 'giveaway_not_winner', 'tip_overpaid']) assert.ok(keys.includes(k), 'finds ' + k);
  assert.ok(!keys.includes('ledger_tampered'), 'every entry was written properly');
  assert.deepEqual(security.integrityCheck(makeDb()), [], 'a clean database has no findings');
})();

(function refundReturnsWhatIsHeld() {
  const db = makeDb();
  const m = { id: 'mat_r1', creatorId: 'usr_p1', joinerId: 'usr_p2', creatorPlayerIds: ['usr_p1'], joinerPlayerIds: ['usr_p2'], status: 'active', entryCents: 500, events: [] };
  db.matches.push(m);
  appendLedger(db, { legacySeed: true, userId: 'usr_p1', amountCents: -500, type: 'match_lock', matchId: m.id });
  appendLedger(db, { legacySeed: true, userId: 'usr_p2', amountCents: -500, type: 'match_lock', matchId: m.id });
  appendLedger(db, { legacySeed: true, userId: 'usr_p2', amountCents: -500, type: 'match_lock', matchId: m.id }); // a doubled lock from the old race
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
  const staffSes = db.sessions.find((s) => s.userId === 'usr_a2');
  staffSes.createdAt = staffSes.presentAt = staffSes.lastSeenAt = new Date(Date.now() - 16 * 60000).toISOString();
  assert.equal(auth.getSessionUser(db, staffToken), null, 'staff sessions end after 15 minutes without activity (no reconnect window)');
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

// Owner rules (October 2026): a 12-hour reconnect window after a Discord sign-in, then the
// session lives while the player is active (15 minutes after the last activity), renewed by that
// activity with no fixed maximum. Staff: active only, at most 7 days.
(function sessionsReconnectFor12HoursThenFollowActivity() {
  const db = makeDb();
  const H = 3600000, M = 60000, t0 = Date.now();
  const token = auth.createSession(db, 'usr_p1', {});
  const ses = db.sessions.find((s) => s.userId === 'usr_p1');
  const at = (ms) => auth.findSession(db, token, t0 + ms)?.user?.id || null;
  // 10:00 sign-in; the player closes the site at 10:05 and comes back at 21:30 (inside 12 hours).
  ses.presentAt = new Date(t0 + 5 * M).toISOString();
  assert.equal(at(11.5 * H), 'usr_p1', 'reconnects within 12 hours without Discord');
  // Still using TokenBlox at 22:00 and on until 02:00: the session stays.
  for (let ms = 11.5 * H; ms <= 16 * H; ms += 10 * M) { assert.equal(at(ms), 'usr_p1', 'active at +' + ms / H + 'h'); auth.markPresent(ses, t0 + ms); }
  // Leaves at 02:00: 14 minutes later a refresh still works, 16 minutes later Discord is needed.
  assert.equal(at(16 * H + 14 * M), 'usr_p1', 'a refresh or short drop is not leaving');
  assert.equal(at(16 * H + 16 * M), null, 'gone for more than 15 minutes after the window: sign in again');
  // Presence can never bring an ended session back.
  assert.equal(auth.sessionAlive(ses, { isAdmin: false }, t0 + 16 * H + 16 * M), false);
  // An active player is never signed out because time passed: activity renews the session
  // (and its stored expiry) at 24 hours, 48 hours, 30 days...
  const t2 = auth.createSession(db, 'usr_p2', {});
  const s2 = db.sessions.find((s) => s.userId === 'usr_p2');
  assert.equal(Date.parse(s2.expiresAt) - t0 <= 12 * H + M, true, 'a new player session lasts the 12-hour window until it is renewed');
  for (let ms = 0; ms <= 49 * H; ms += 10 * M) { assert.equal(auth.findSession(db, t2, t0 + ms)?.user.id, 'usr_p2', 'active at +' + (ms / H).toFixed(1) + 'h'); auth.markPresent(s2, t0 + ms, { isAdmin: false }); }
  assert.ok(Date.parse(s2.expiresAt) >= t0 + 49 * H + 14 * M, 'the stored expiry moved with the activity');
  const long = db.sessions.find((s) => s.userId === 'usr_p2');
  long.createdAt = new Date(t0 - 40 * 24 * H).toISOString(); long.presentAt = new Date(t0 + 49 * H).toISOString();
  assert.equal(auth.findSession(db, t2, t0 + 49 * H + 5 * M)?.user.id, 'usr_p2', 'a player active for 40 days in a row is still signed in');
  assert.equal(auth.findSession(db, t2, t0 + 49 * H + 16 * M), null, 'and is signed out 15 minutes after leaving');
  // An ended session is never renewed by a late heartbeat (it is not found any more).
  assert.equal(auth.sessionAlive(s2, { isAdmin: false }, t0 + 49 * H + 16 * M), false);
  // A player session from before this change (a fixed 24-hour expiry) is renewed the same way.
  const t4 = auth.createSession(db, 'usr_p1', {});
  const s4 = db.sessions.filter((s) => s.userId === 'usr_p1').at(-1);
  s4.expiresAt = new Date(t0 + 24 * H).toISOString();
  for (let ms = 12 * H; ms <= 30 * H; ms += 10 * M) auth.markPresent(s4, t0 + ms, { isAdmin: false });
  assert.equal(auth.findSession(db, t4, t0 + 30 * H + M)?.user.id, 'usr_p1', 'old 24-hour sessions no longer end active players');
  // Background polls (which only move lastSeenAt) never keep an old session alive.
  const t3 = auth.createSession(db, 'usr_p2', {});
  const s3 = db.sessions.filter((s) => s.userId === 'usr_p2').at(-1);
  s3.lastSeenAt = new Date(t0 + 13 * H).toISOString();
  assert.equal(auth.findSession(db, t3, t0 + 13 * H + M), null, 'a forgotten tab polling in the background does not extend the session');
  // markPresent writes at most once a minute.
  assert.equal(auth.markPresent(s2, Date.parse(s2.presentAt) + 30000), false);
  // Staff: alive while active, gone after 15 quiet minutes even right after signing in.
  const ts = auth.createSession(db, 'usr_a2', {});
  const ss = db.sessions.filter((s) => s.userId === 'usr_a2').at(-1);
  assert.equal(auth.findSession(db, ts, t0 + 14 * M)?.user.id, 'usr_a2');
  assert.equal(auth.findSession(db, ts, t0 + 16 * M), null, 'staff never get the 12-hour reconnect window');
  for (let ms = 0; ms < 30 * H; ms += 10 * M) auth.markPresent(ss, t0 + ms, { isAdmin: true });
  assert.equal(auth.findSession(db, ts, t0 + 30 * H)?.user.id, 'usr_a2', 'active staff are not signed out after 12 or 24 hours');
  // Staff keep the stricter rule: activity never stretches a staff session past 7 days.
  for (let ms = 30 * H; ms <= 7 * 24 * H + H; ms += 10 * M) auth.markPresent(ss, t0 + ms, { isAdmin: true });
  assert.equal(auth.findSession(db, ts, t0 + 7 * 24 * H + 2 * M), null, 'a staff session ends at 7 days even when active');
  // Logout ends it at once.
  auth.destroySession(db, token);
  assert.equal(auth.findSession(db, token, t0 + M), null);
  // What counts as the player being there.
  const req = (method, url, headers = {}) => ({ method, url, headers });
  const mdb = { matches: [{ id: 'mat_aa11', status: 'active', creatorId: 'usr_p1', joinerId: 'usr_p2', creatorPlayerIds: ['usr_p1'], joinerPlayerIds: ['usr_p2'] }, { id: 'mat_bb22', status: 'settled', creatorId: 'usr_p1', joinerId: 'usr_p2', creatorPlayerIds: ['usr_p1'], joinerPlayerIds: ['usr_p2'] }] };
  const p1 = { id: 'usr_p1', isAdmin: false };
  assert.equal(auth.countsAsPresence(req('GET', '/matches', { accept: 'text/html' }), p1, mdb), true, 'a page load');
  assert.equal(auth.countsAsPresence(req('POST', '/matches/create'), p1, mdb), true, 'an action');
  assert.equal(auth.countsAsPresence(req('GET', '/notifications/live', { accept: 'application/json' }), p1, mdb), false, 'a background poll');
  assert.equal(auth.countsAsPresence(req('GET', '/shop', { accept: 'text/html', 'x-pf-prefetch': '1' }), p1, mdb), false, 'a hover prefetch');
  assert.equal(auth.countsAsPresence(req('GET', '/matches/mat_aa11/live', { accept: 'application/json' }), p1, mdb), true, 'the live room of a match the player is playing');
  assert.equal(auth.countsAsPresence(req('GET', '/matches/mat_aa11/live', { accept: 'application/json' }), { id: 'usr_x' }, mdb), false, 'a spectator');
  assert.equal(auth.countsAsPresence(req('GET', '/matches/mat_bb22/live', { accept: 'application/json' }), p1, mdb), false, 'a finished match');
  assert.equal(auth.sessionCookie('abc').includes('Max-Age=43200'), true, 'a player cookie lasts the 12-hour window (renewed with activity)');
  assert.ok(/HttpOnly/.test(auth.sessionCookie('abc')) && /SameSite=Lax/.test(auth.sessionCookie('abc')));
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
  const saved = { TRUST_PROXY: process.env.TRUST_PROXY, CF_EDGE_SECRET: process.env.CF_EDGE_SECRET, CF_EDGE_REQUIRED: process.env.CF_EDGE_REQUIRED };
  const restore = () => { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v; };
  try {
    delete process.env.TRUST_PROXY; delete process.env.CF_EDGE_SECRET; delete process.env.CF_EDGE_REQUIRED;
    const spoof = { 'x-forwarded-for': '1.2.3.4', 'x-real-ip': '5.6.7.8', 'cf-connecting-ip': '9.9.9.9' };
    // Straight from the internet: every header naming a visitor is ignored.
    assert.equal(security.clientIp(req('203.0.113.50', spoof)), '203.0.113.50', 'a visitor cannot pick their own address');
    // Railway: its internal hops (100.64.0.0/10) are never a visitor; Railway's X-Real-IP is.
    assert.equal(security.clientIp(req('100.64.0.8', { 'x-real-ip': '198.51.100.7', 'x-forwarded-for': '1.2.3.4, 198.51.100.7' })), '198.51.100.7');
    assert.equal(security.clientIp(req('100.64.0.8', { 'x-real-ip': '100.64.0.9', 'x-forwarded-for': '198.51.100.7' })), '198.51.100.7', 'an internal X-Real-IP is not a visitor');
    assert.equal(security.clientIp(req('100.64.0.8', { 'cf-connecting-ip': '9.9.9.9', 'x-real-ip': '198.51.100.7' })), '198.51.100.7', 'CF headers are ignored without Cloudflare mode');
    assert.equal(security.clientIp(req('10.0.0.2', { 'x-forwarded-for': '1.2.3.4, 198.51.100.7' })), '198.51.100.7', 'behind a local proxy the right-most address is used');
    assert.equal(security.clientIp(req('10.0.0.2', { 'x-forwarded-for': 'not-an-ip' })), '10.0.0.2');
    for (const [ip, internal] of [['100.64.0.8', true], ['100.127.255.254', true], ['100.63.255.255', false], ['100.128.0.1', false], ['169.254.1.1', true], ['fe80::1', true], ['fd12:3456::1', true], ['8.8.8.8', false]]) assert.equal(security.isPrivateAddress(ip), internal, ip);
    process.env.TRUST_PROXY = '0';
    assert.equal(security.clientIp(req('100.64.0.8', spoof)), '100.64.0.8');
    // Cloudflare in front of Railway.
    process.env.TRUST_PROXY = 'cloudflare';
    const SECRET = 'edge-secret-' + 'x'.repeat(24);
    assert.equal(security.clientIp(req('100.64.0.8', { 'cf-connecting-ip': '9.9.9.9', 'x-real-ip': '198.51.100.7' })), '198.51.100.7', 'without CF_EDGE_SECRET, CF-Connecting-IP is never trusted');
    process.env.CF_EDGE_SECRET = SECRET;
    const viaEdge = { 'x-tokenblox-edge': SECRET, 'cf-connecting-ip': '203.0.113.99', 'x-real-ip': '172.68.1.1' };
    assert.equal(security.clientIp(req('100.64.0.8', viaEdge)), '203.0.113.99', 'through our Cloudflare the visitor address is used');
    assert.ok(security.edgeVerified(req('100.64.0.8', viaEdge)));
    // Spoofing attempts straight at the Railway address.
    // Spoofing attempts straight at the Railway address: no header counts, not even X-Real-IP.
    assert.equal(security.clientIp(req('100.64.0.8', { 'cf-connecting-ip': '9.9.9.9', 'x-real-ip': '198.51.100.66', 'x-forwarded-for': '198.51.100.67' })), '100.64.0.8', 'no edge secret: every visitor header is ignored');
    assert.equal(security.clientIp(req('100.64.0.8', { 'x-tokenblox-edge': 'guess', 'cf-connecting-ip': '9.9.9.9', 'x-real-ip': '198.51.100.66' })), '100.64.0.8', 'a wrong edge secret is ignored');
    assert.equal(security.clientIp(req('100.64.0.8', { 'x-tokenblox-edge': SECRET.slice(0, -1), 'cf-connecting-ip': '9.9.9.9', 'x-real-ip': '198.51.100.66' })), '100.64.0.8', 'an almost-right secret is ignored');
    assert.equal(security.clientIp(req('100.64.0.8', { 'x-tokenblox-edge': SECRET + SECRET, 'cf-connecting-ip': '9.9.9.9' })), '100.64.0.8', 'a longer value containing the secret is ignored');
    assert.equal(security.clientIp(req('100.64.0.8', { 'x-tokenblox-edge': [SECRET, SECRET], 'cf-connecting-ip': '9.9.9.9' })), '100.64.0.8', 'a repeated header is ignored');
    assert.ok(security.isPrivateAddress(security.clientIp(req('100.64.0.8', { 'x-real-ip': '198.51.100.66' }))), 'direct callers count as the internal hop, which is never blocked or banned');
    assert.equal(security.clientIp(req('203.0.113.50', viaEdge)), '203.0.113.50', 'the secret only counts on traffic from Railway\'s network');
    assert.equal(security.clientIp(req('100.64.0.8', { ...viaEdge, 'cf-connecting-ip': '10.1.2.3' })), '100.64.0.8', 'a private CF-Connecting-IP is not a visitor');
    assert.equal(security.clientIp(req('100.64.0.8', { ...viaEdge, 'cf-connecting-ip': 'not-an-ip' })), '100.64.0.8', 'garbage CF-Connecting-IP is not a visitor');
    assert.equal(security.edgeRequired(), false, 'Cloudflare-only mode needs CF_EDGE_REQUIRED=1');
    process.env.CF_EDGE_REQUIRED = '1';
    assert.equal(security.edgeRequired(), true);
    process.env.CF_EDGE_SECRET = 'too-short';
    assert.equal(security.edgeRequired(), false, 'a short secret never switches Cloudflare-only mode on');
    assert.equal(security.edgeVerified(req('100.64.0.8', { 'x-tokenblox-edge': 'too-short' })), false);
  } finally { restore(); }
  assert.equal(security.networkKey('2001:db8:1:2:3:4:5:6'), security.networkKey('2001:db8:1:2:ffff::1'), 'IPv6 compares by /64');
})();

(function sameConnectionIgnoresInternalAddresses() {
  const db = makeDb();
  const [p1, p2] = db.users.filter((u) => !u.isAdmin);
  p1.lastIp = '100.64.0.8'; p2.lastIp = '100.64.0.8';
  assert.equal(_test.sharedNetworkConflict(db, [p1.id], [p2.id]), null, "Railway's internal address is not a shared connection");
  p1.lastIp = '203.0.113.5'; p2.lastIp = '203.0.113.5';
  assert.ok(_test.sharedNetworkConflict(db, [p1.id], [p2.id]), 'a real shared public address still counts');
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
  appendLedger(db, { legacySeed: true, userId: 'usr_p1', amountCents: 60000, type: 'admin_adjustment', actorUserId: mod.id });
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
  require('./helpers/fund').fundBusiness(db, 100); require('./helpers/fund').fundStaff(db, mod, 10);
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
