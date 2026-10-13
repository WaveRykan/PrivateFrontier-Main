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
  staffSes.createdAt = staffSes.presentAt = staffSes.lastSeenAt = new Date(Date.now() - 2 * 86400000).toISOString();
  assert.equal(auth.getSessionUser(db, staffToken).id, 'usr_a2', 'a staff session survives 2 quiet days');
  staffSes.createdAt = staffSes.presentAt = staffSes.lastSeenAt = new Date(Date.now() - 3 * 86400000 - 60000).toISOString();
  assert.equal(auth.getSessionUser(db, staffToken), null, 'staff sessions end after 3 days without recorded activity');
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

// Owner rules (October 2026): players stay signed in. Inactivity is never a reason to sign a player
// out; only logout, revocation, a ban or suspension, or the browser losing the cookie end the
// session (lib/auth.js). Staff keep the strict rules: active only, at most 7 days.
(function playersStaySignedInStaffStayStrict() {
  const db = makeDb();
  const H = 3600000, M = 60000, D = 24 * H, t0 = Date.now();
  const token = auth.createSession(db, 'usr_p1', {});
  const ses = db.sessions.find((s) => s.userId === 'usr_p1');
  const at = (ms, tok = token) => auth.findSession(db, tok, t0 + ms)?.user?.id || null;
  // A visit: the session is found, presence is recorded and the session renewed (server.js).
  const visit = (ms, tok = token) => { const f = auth.findSession(db, tok, t0 + ms); if (!f) return null; auth.markPresent(f.session, t0 + ms); auth.renewSession(f.session, f.user, t0 + ms); return f.user.id; };
  assert.ok(Date.parse(ses.expiresAt) - t0 >= 399 * D, 'a new player session lasts 400 days (the longest a browser keeps a cookie)');
  // 1. Refreshing and changing pages.
  for (let ms = 0; ms <= 10 * M; ms += M) assert.equal(visit(ms), 'usr_p1', 'refresh or page change at +' + ms / M + ' min');
  // 3–6. Not one request for 12 hours, 24 hours, 7 days, 30 days (and longer): still signed in.
  for (const [label, ms] of [['15 minutes', 16 * M], ['12 hours', 12 * H + M], ['24 hours', 24 * H + M], ['7 days', 7 * D + M], ['30 days', 30 * D + M], ['90 days', 90 * D], ['a year', 365 * D]]) {
    assert.equal(at(10 * M + ms), 'usr_p1', 'inactive for ' + label + ': still signed in');
    assert.equal(auth.sessionAlive(ses, { isAdmin: false }, t0 + 10 * M + ms), true, 'the session tick keeps it too after ' + label);
  }
  // Coming back after 30 days renews the session for another 400 days.
  assert.equal(visit(30 * D), 'usr_p1');
  assert.ok(Date.parse(ses.expiresAt) >= t0 + 430 * D - M, 'a visit renews the session');
  // The only time limit: 400 days without opening TokenBlox at all, when browsers drop the cookie too.
  assert.equal(at(30 * D + 399 * D), 'usr_p1');
  assert.equal(at(30 * D + 400 * D + M), null, '400 days without any visit ends it, like the browser cookie');
  // Renewal (a database write and a new cookie) happens at most once a day.
  const t2 = auth.createSession(db, 'usr_p2', {});
  const s2 = db.sessions.find((s) => s.userId === 'usr_p2');
  const p2 = { id: 'usr_p2', isAdmin: false };
  assert.equal(auth.renewSession(s2, p2, t0 + H), false, 'not renewed again within a day');
  assert.equal(auth.renewSession(s2, p2, t0 + D + M), true, 'renewed after a day');
  // 7. Prolonged continuous activity: 49 hours of page loads every 10 minutes, then 40 days.
  for (let ms = 0; ms <= 49 * H; ms += 10 * M) assert.equal(visit(ms, t2), 'usr_p2', 'active at +' + (ms / H).toFixed(1) + 'h');
  for (let ms = 49 * H; ms <= 40 * D; ms += 6 * H) assert.equal(visit(ms, t2), 'usr_p2', 'active on day ' + Math.floor(ms / D));
  // 8. Losing the connection for a few hours in the middle of a session, then coming back.
  assert.equal(at(40 * D + 3 * H, t2), 'usr_p2', 'back after 3 hours offline');
  assert.equal(visit(40 * D + 3 * H, t2), 'usr_p2');
  // Old sessions from the earlier rules (a fixed 24-hour expiry, quiet for more than 15 minutes
  // after the 12-hour window) are kept and renewed on the next visit.
  const t4 = auth.createSession(db, 'usr_p1', {});
  const s4 = db.sessions.filter((s) => s.userId === 'usr_p1').at(-1);
  Object.assign(s4, { createdAt: new Date(t0 - 20 * H).toISOString(), presentAt: new Date(t0 - 3 * H).toISOString(), expiresAt: new Date(t0 + 4 * H).toISOString() });
  assert.equal(visit(0, t4), 'usr_p1', 'an older session is not ended for inactivity');
  assert.ok(Date.parse(s4.expiresAt) >= t0 + 399 * D, 'and is renewed to the full 400 days');
  // A session that already ended is never brought back.
  const t5 = auth.createSession(db, 'usr_p1', {});
  const s5 = db.sessions.filter((s) => s.userId === 'usr_p1').at(-1);
  s5.expiresAt = new Date(t0 - M).toISOString();
  assert.equal(at(0, t5), null);
  assert.equal(auth.sessionAlive(s5, { isAdmin: false }, t0), false);
  // Logout ends it at once.
  auth.destroySession(db, token);
  assert.equal(at(M), null, 'logout ends the session');
  // markPresent writes at most once a minute.
  auth.markPresent(s2, t0);
  assert.equal(auth.markPresent(s2, t0 + 30000), false);
  // Staff, Moderators and the Owner (owner decision, October 2026): signed out after 3 days
  // without recorded activity, kept alive by the heartbeat while they use the site, never
  // renewed, and never longer than 7 days from sign-in even when active.
  const ts = auth.createSession(db, 'usr_a2', {});
  const ss = db.sessions.filter((s) => s.userId === 'usr_a2').at(-1);
  const staffExpiry = ss.expiresAt;
  assert.equal(at(16 * M, ts), 'usr_a2', 'staff are no longer signed out after 15 quiet minutes');
  assert.equal(at(3 * D - M, ts), 'usr_a2', 'still signed in just before 3 quiet days');
  assert.equal(at(3 * D + M, ts), null, 'staff are signed out after 3 days without recorded activity');
  ss.presentAt = new Date(t0).toISOString();
  for (let ms = 0; ms <= 4 * D; ms += 2 * H) auth.markPresent(ss, t0 + ms); // the heartbeat of a tab in use
  assert.equal(at(4 * D + M, ts), 'usr_a2', 'active staff stay signed in past 3 days');
  assert.equal(auth.renewSession(ss, { id: 'usr_a2', isAdmin: true }, t0 + 4 * D), false, 'a staff session is never renewed');
  assert.equal(ss.expiresAt, staffExpiry);
  for (let ms = 4 * D; ms <= 7 * D + H; ms += 2 * H) auth.markPresent(ss, t0 + ms);
  assert.equal(at(7 * D - M, ts), 'usr_a2', 'active staff are still signed in before day 7');
  assert.equal(at(7 * D + 2 * M, ts), null, 'a staff session ends at 7 days even when active');
  // Background polls (which only move lastSeenAt) never count as activity.
  const tf = auth.createSession(db, 'usr_a2', {});
  const sf = db.sessions.filter((s) => s.userId === 'usr_a2').at(-1);
  sf.createdAt = sf.presentAt = new Date(t0).toISOString();
  sf.lastSeenAt = new Date(t0 + 3 * D + 2 * H).toISOString();
  assert.equal(at(3 * D + H, tf), null, 'a forgotten staff tab polling in the background does not keep the session past 3 days');
  // A player made staff moves to the staff rules at once.
  const tp = auth.createSession(db, 'usr_p2', {});
  const sp = db.sessions.filter((s) => s.userId === 'usr_p2').at(-1);
  db.users.find((u) => u.id === 'usr_p2').isAdmin = true;
  assert.equal(at(3 * D + M, tp), null, 'a promoted player follows the staff rules');
  db.users.find((u) => u.id === 'usr_p2').isAdmin = false;
  assert.equal(auth.renewSession(sp, { id: 'usr_p2', isAdmin: false }, t0), false);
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
  // 2. Closing and reopening the browser: the cookie is persistent (Max-Age), never a
  // browser-session cookie, and lasts as long as the session.
  assert.equal(auth.sessionCookie('abc').includes('Max-Age=34560000'), true, 'a player cookie lasts 400 days (renewed with the session)');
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
  // Usernames that are also scanner words are valid player pages (and never strike the viewer).
  for (const url of ['/players/Actuator', '/players/PMA', '/players/HNAP1', '/players/Boaform', '/players/phpMyAdmin', '/api/players/Actuator/card', '/api/players/pma/compare', '/players/HNAP1/marker']) assert.equal(f('GET', url), null, 'allows ' + url);
  for (const url of ['/pma/', '/phpmyadmin', '/actuator/health', '/admin/phpmyadmin/', '/players/Vortex/actuator', '/players/x/phpmyadmin/index.php', '/HNAP1/', '/boaform/admin']) assert.ok(f('GET', url), 'still blocks ' + url);
  // A Host header that is not a host name is a 400 here, never a server error later.
  for (const host of ['a b', 'x:99999', '[::1']) assert.equal(security.filterRequest({ method: 'GET', headers: { host } }, '/login')?.status, 400, 'refuses Host ' + host);
  for (const host of ['tokenblox.example', '127.0.0.1:3000', '[::1]:3000', undefined]) assert.equal(security.filterRequest({ method: 'GET', headers: { host } }, '/login'), null, 'allows Host ' + host);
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
  const code = giftCards.createGiftCards(db, mod, { amountTokens: 5 }).codes[0]; // stored only as a hash + encrypted copy
  assert.match(giftCards.redeemGiftCard(db, mod, code).error, /you created/);
  assert.ok(giftCards.redeemGiftCard(db, db.users.find((u) => u.id === 'usr_p1'), code).ok !== false);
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

// Bot API wrong-key alerts (October 2026): a burst from several addresses gives the owner one
// alert; every request is still its own row in Admin -> Security.
(() => {
  const db = makeDb();
  const alerts = () => db.notifications.filter((n) => n.userId === 'usr_a1' && n.type === 'security_alert' && /bot api auth failed/.test(n.title)).length;
  const before = alerts();
  for (const ip of ['203.0.113.7', '203.0.113.8', '198.51.100.9']) security.logEvent(db, { type: 'bot_api_auth_failed', severity: 'high', ip, detail: 'A request to the TokenBlox Bot API had no key (GET /api/bot/support/outbox, client: curl/8.5.0).' });
  assert.equal(alerts() - before, 1, 'one alert for the burst');
  assert.equal(db.securityEvents.filter((e) => e.type === 'bot_api_auth_failed').length, 3, 'every address is still recorded');
  security.logEvent(db, { type: 'ip_blocked', severity: 'high', ip: '203.0.113.7', detail: 'x' });
  security.logEvent(db, { type: 'ip_blocked', severity: 'high', ip: '203.0.113.8', detail: 'y' });
  assert.equal(db.notifications.filter((n) => n.userId === 'usr_a1' && /ip blocked/.test(n.title)).length >= 2, true, 'other alert types still alert per address');
})();

// Admin -> Security: a ledger whose seals all check out but which no longer ends where TokenBlox
// saved it offers "Accept current ledger end" (scope=head, allowed with paid Tokens too); a broken
// seal keeps the full "Accept the current ledger" only.
(() => {
  const os = require('os'), fs = require('fs'), path = require('path');
  const backups = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-sec-page-'));
  const prev = process.env.BACKUP_DIR;
  process.env.BACKUP_DIR = backups; // never list the real data folder
  try {
    const page = require('../lib/securityhtml').securityPage;
    const db = makeDb();
    const owner = db.users.find((u) => u.id === 'usr_a1');
    db.ledger[1].amountCents += 1;
    const sealIssue = security.integrityCheck(db).find((i) => i.key === 'ledger_tampered');
    assert.ok(sealIssue && !sealIssue.head, 'an edited entry is not a head-only problem');
    db.securityState = { lastIssues: [sealIssue] };
    let html = page(db, owner);
    assert.match(html, />Accept the current ledger</);
    assert.ok(!html.includes('name="scope" value="head"'), 'no head-only action for a broken seal');
    db.securityState = { lastIssues: [{ key: 'ledger_tampered', severity: 'critical', head: true, text: 'The ledger is shorter than, or different from, the last one TokenBlox saved.' }] };
    html = page(db, owner);
    assert.match(html, />Accept current ledger end</);
    assert.ok(html.includes('name="scope" value="head"'));
    assert.match(html, /Every transaction still has a valid seal/);
    assert.ok(!html.includes('>Accept the current ledger<'), 'only the head-only action is offered');
    // The backups list shows how many uploaded files each backup holds.
    const zlib = require('zlib'), h = 'a'.repeat(64);
    fs.writeFileSync(path.join(backups, 'db-2026-10-01T10-00-00-000Z.json.gz'), zlib.gzipSync('{}'));
    fs.writeFileSync(path.join(backups, 'files-db-2026-10-01T10-00-00-000Z.json.gz'), zlib.gzipSync(JSON.stringify({ version: 1, files: { 'uploads/a.png': { sha256: h, bytes: 1 }, 'backgrounds/bgc_0123456789abcdef.png': { sha256: h, bytes: 1 }, 'giftcard-images/b.png': { sha256: h, bytes: 1 } } })));
    fs.writeFileSync(path.join(backups, 'db-2026-09-01T10-00-00-000Z.json.gz'), zlib.gzipSync('{}')); // made before files were kept
    html = page(db, owner);
    assert.match(html, /<th>Files<\/th>/);
    assert.match(html, /KB<\/td><td>3<\/td>/, 'the backup with a file list shows 3 files');
    assert.match(html, /Database only/, 'an older backup shows it has no files');
    assert.ok(!html.includes('files-db-'), 'file lists are not offered as backups');
  } finally {
    if (prev === undefined) delete process.env.BACKUP_DIR; else process.env.BACKUP_DIR = prev;
    fs.rmSync(backups, { recursive: true, force: true });
  }
})();

console.log('TokenBlox security smoke tests passed');
