// Match Results & Dispute Management (October 2026 rules): every result combination, the result
// deadline (5 minutes, 3 with VIP), the 25-minute no-result case, IMPORTANT after 5 unclaimed
// minutes, claims / joins / take-overs / releases, the 5-minute proof time (no automatic award),
// rematch votes, chat evidence (links and uploads), penalties, the owner override, tournaments,
// payouts that happen once, and timers that survive a restart. Routes run through the real
// lib/v9.js handler with a small fake request, so no server, network or database is needed.
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { defaultDb, normalizeDb, appendLedger, userBalance, DATA_DIR } = require('../lib/store');
// Uploaded test files land in DATA_DIR/uploads; the test deletes every file it created.
const createdFiles = [];
const v9 = require('../lib/v9');
const { _test, applyDeadlines } = v9;
const disputes = require('../lib/disputes');
const roles = require('../lib/roles');
const html = require('../lib/html');

const MIN = 60000;
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const ahead = (ms) => new Date(Date.now() + ms).toISOString();
function user(id, username, extra = {}) {
  return { id, username, displayName: username, discordId: '2000000000000000' + id.replace(/\D/g, '').padStart(2, '0'), platformPreference: 'both', mainRegion: 'EU', acceptableRegions: [], accountStanding: 'good', connections: {}, streamerMode: {}, notificationPreferences: {}, ...extra };
}
function seed() {
  const db = defaultDb();
  db.users = [user('usr_1', 'Alpha'), user('usr_2', 'Bravo'), user('usr_3', 'Charlie'), user('usr_4', 'Delta'), user('usr_5', 'Echo'),
    user('usr_7', 'StaffSam', { isAdmin: true, staffRole: 'admin' }), user('usr_6', 'StaffTia', { isAdmin: true, staffRole: 'admin' }),
    user('usr_8', 'ModMia', { isAdmin: true, staffRole: 'mod' }), user('usr_9', 'Boss', { isAdmin: true, staffRole: 'owner' })];
  db.teams = [
    { id: 'team_a', name: 'Alpha Team', ownerId: 'usr_1', memberIds: ['usr_1', 'usr_2'], roles: { usr_1: 'owner', usr_2: 'member' }, activity: [], maxMembers: 5 },
    { id: 'team_b', name: 'Charlie Team', ownerId: 'usr_3', memberIds: ['usr_3', 'usr_4'], roles: { usr_3: 'owner', usr_4: 'member' }, activity: [], maxMembers: 5 }
  ];
  for (const u of db.users) appendLedger(db, { legacySeed: true, userId: u.id, amountCents: 10000, type: 'test_credit', note: 'Dispute smoke seed' });
  normalizeDb(db); db.settings.finance = { ...(db.settings.finance || {}), legacyTokensUsable: true };
  return db;
}
const U = (db, id) => db.users.find((u) => u.id === id);
// A 1v1 (or 2v2) Token match that is live, with both entries locked, started `startedAgo` ago.
function live(db, { mode = '1v1', entry = 500, startedAgo = 3 * MIN } = {}) {
  const a = U(db, 'usr_1'), c = U(db, mode === '2v2' ? 'usr_3' : 'usr_2');
  const m = _test.createMatch(db, a, { mode, region: 'EU', ruleset: 'Standard', firstTo: 5, entryCents: entry, ...(mode === '2v2' ? { rosterChoice: 'team_a|usr_2', teammateEntry: 'split' } : {}) }).match;
  assert.ok(m, 'match created');
  m.joinerId = c.id; m.joinerPlayerIds = mode === '2v2' ? ['usr_3', 'usr_4'] : [c.id];
  for (const uid of mode === '2v2' ? ['usr_2', 'usr_3', 'usr_4'] : [c.id]) appendLedger(db, { legacySeed: true, userId: uid, amountCents: -entry, type: 'match_lock', matchId: m.id, note: 'Entry locked' });
  m.status = 'active'; m.startedAt = ago(startedAgo); m.resultAvailableAt = ago(startedAgo - 2 * MIN); m.readyUserIds = [...new Set([...(m.creatorPlayerIds || []), ...m.joinerPlayerIds])];
  return m;
}
const ledgerOf = (db, m, type) => db.ledger.filter((e) => e.matchId === m.id && e.type === type);
const notes = (db, uid, type) => (db.notifications || []).filter((n) => n.userId === uid && (!type || n.type === type));

// The real route handler with a fake request: returns { location, msg, status, body }.
async function call(db, actor, method, pathname, body = {}, { multipart = null, headers = {} } = {}) {
  const out = {};
  const req = { method, headers: { ...headers, ...(multipart ? { 'content-type': 'multipart/form-data; boundary=' + multipart.boundary } : {}) }, preReadBody: multipart ? multipart.body : null, socket: {} };
  const res = new (require('stream').PassThrough)();
  res.writeHead = (st, h) => { out.status = st; out.headers = h; }; res.resume();
  const ctx = {
    req, res, url: new URL('http://x' + pathname), pathname, db,
    saveDb() {}, send(r, status, b) { out.status = status; out.body = b; }, sendJson(r, status, b) { out.status = status; out.json = b; },
    redirect(r, loc) { out.location = loc; out.msg = decodeURIComponent((String(loc).match(/msg=([^&]*)/) || [])[1] || ''); },
    parseBody: async () => body,
    requireUser: () => actor ? { user: actor } : null,
    requireAdmin: () => actor && actor.isAdmin ? { user: actor } : null,
    requirePermission: (rq, rs, d, key) => actor && roles.can(d, actor, key) ? { user: actor } : (out.status = 403, null),
    botApiAuthorized: () => false
  };
  const handled = await v9.handle(ctx);
  assert.ok(handled, 'route handled: ' + method + ' ' + pathname);
  if (out.headers && !res.writableEnded) await new Promise((done) => res.on('finish', done));
  return out;
}
const report = (db, who, m, result, method) => call(db, U(db, who), 'POST', '/matches/' + m.id + '/report', { result, ...(method ? { method } : {}) });
function multipartBody(fields, files) {
  const boundary = 'pfTestBoundary' + Date.now();
  const parts = [];
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  for (const f of files) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${f.name}"\r\nContent-Type: ${f.mime}\r\n\r\n`), f.data, Buffer.from('\r\n'));
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { boundary, body: Buffer.concat(parts) };
}
const PNG = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(64, 1)]);
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(64, 2)]);

const tests = [];
const test = (name, fn) => tests.push([name, fn]);

test('roles are called Staff, Moderator and Admin, with short chat badges', () => {
  assert.deepEqual(roles.ROLE_LABELS, { admin: 'Staff', mod: 'Moderator', owner: 'Admin' });
  assert.match(html.roleTag({ staffRole: 'admin' }, true, true), /role-admin[^>]*>STAFF</);
  assert.match(html.roleTag({ staffRole: 'mod' }, true, true), />MOD</);
  assert.match(html.roleTag({ staffRole: 'owner' }, true, true), />ADMIN</);
  assert.match(html.roleTag({ staffRole: 'owner' }), />Admin</);
});

test('Victory and Defeat unlock after 2 minutes for everyone (VIP too) and only team hosts report', async () => {
  const db = seed(); const m = live(db, { mode: '2v2', startedAgo: 30000 }); m.resultAvailableAt = ahead(90000);
  U(db, 'usr_1').vipUntil = ahead(86400000);
  let r = await report(db, 'usr_1', m, 'victory', 'score');
  assert.match(r.msg, /unlock in/); assert.equal((m.reports || []).length, 0);
  m.resultAvailableAt = ago(1000);
  r = await report(db, 'usr_2', m, 'victory', 'score');
  assert.match(r.msg, /host/); assert.equal((m.reports || []).length, 0, 'a teammate cannot report');
});

test('Victory + Defeat settles at once for the Victory side, paid once', async () => {
  const db = seed(); const m = live(db);
  await report(db, 'usr_1', m, 'victory', 'score');
  assert.equal(m.status, 'confirming');
  await report(db, 'usr_2', m, 'defeat');
  assert.equal(m.status, 'settled'); assert.equal(m.winnerId, 'usr_1'); assert.equal(m.settledBy, 'players');
  assert.equal(ledgerOf(db, m, 'match_prize').length >= 1, true);
  const paid = ledgerOf(db, m, 'match_prize').length;
  assert.equal(_test.settle(db, m, 'usr_2', 'staff', 'again'), false, 'a settled match is never paid twice');
  applyDeadlines(db, m); applyDeadlines(db, m);
  assert.equal(ledgerOf(db, m, 'match_prize').length, paid);
  assert.ok(!m.case, 'agreeing results open no case');
});

test('Defeat + Victory: the other side wins; results cannot be changed', async () => {
  const db = seed(); const m = live(db);
  await report(db, 'usr_1', m, 'defeat');
  const again = await report(db, 'usr_1', m, 'victory', 'score');
  assert.match(again.msg, /cannot be changed/); assert.equal(m.reports.length, 1);
  await report(db, 'usr_2', m, 'victory', 'score');
  assert.equal(m.status, 'settled'); assert.equal(m.winnerId, 'usr_2');
});

test('Victory + no response: the reporter wins after 5 minutes (3 when anyone has VIP)', async () => {
  const db = seed(); const m = live(db);
  await report(db, 'usr_1', m, 'victory', 'score');
  const wait = Date.parse(m.reportAnswerBy) - Date.now();
  assert.ok(wait > 4.9 * MIN && wait <= 5 * MIN, '5 minutes without VIP');
  applyDeadlines(db, m); assert.equal(m.status, 'confirming', 'still waiting before the deadline');
  m.reportAnswerBy = ago(1000); applyDeadlines(db, m);
  assert.equal(m.status, 'settled'); assert.equal(m.winnerId, 'usr_1'); assert.equal(m.settledBy, 'no-response');
  const db2 = seed(); U(db2, 'usr_2').vipUntil = ahead(86400000); const m2 = live(db2);
  await report(db2, 'usr_1', m2, 'victory', 'score');
  const wait2 = Date.parse(m2.reportAnswerBy) - Date.now();
  assert.ok(wait2 > 2.9 * MIN && wait2 <= 3 * MIN, '3 minutes when the OTHER player has VIP');
});

test('Defeat + no response: the opponent wins at the deadline', async () => {
  const db = seed(); const m = live(db);
  await report(db, 'usr_2', m, 'defeat');
  m.reportAnswerBy = ago(1000); applyDeadlines(db, m);
  assert.equal(m.status, 'settled'); assert.equal(m.winnerId, 'usr_1');
});

test('By Time only after the 7-minute join time', async () => {
  const db = seed(); const m = live(db, { startedAgo: 4 * MIN });
  let r = await report(db, 'usr_1', m, 'victory', 'time');
  assert.match(r.msg, /By Time/); assert.equal((m.reports || []).length, 0);
  m.startedAt = ago(8 * MIN);
  r = await report(db, 'usr_1', m, 'victory', 'time');
  assert.equal(m.reports[0].method, 'time'); assert.equal(m.reports[0].result, 'victory');
});

test('older pages that send winnerId still work', async () => {
  const db = seed(); const m = live(db);
  await call(db, U(db, 'usr_1'), 'POST', '/matches/' + m.id + '/report', { winnerId: 'usr_1' });
  await call(db, U(db, 'usr_2'), 'POST', '/matches/' + m.id + '/report', { winnerId: 'usr_1' });
  assert.equal(m.status, 'settled'); assert.equal(m.winnerId, 'usr_1');
});

test('both Victory: dispute, 5-minute proof time, staff notified, prize frozen, no automatic award', async () => {
  const db = seed(); const m = live(db);
  const before1 = userBalance(db, 'usr_1');
  await report(db, 'usr_1', m, 'victory', 'score');
  await report(db, 'usr_2', m, 'victory', 'score');
  assert.equal(m.status, 'disputed'); assert.ok(m.case && m.case.kind === 'dispute' && m.case.status === 'pending');
  const proof = Date.parse(m.disputeDeadlineAt) - Date.now();
  assert.ok(proof > 4.9 * MIN && proof <= 5 * MIN, '5-minute proof time');
  assert.equal(ledgerOf(db, m, 'match_prize').length, 0, 'nothing paid during a dispute');
  assert.equal(userBalance(db, 'usr_1'), before1, 'only this match entry stays locked; the rest of the wallet is untouched');
  for (const s of ['usr_7', 'usr_8', 'usr_9']) assert.ok(notes(db, s, 'staff_dispute').length >= 1, 'staff notified: ' + s);
  // Only Team A sends proof (a link in the chat); the proof time ends: staff review, no winner.
  await call(db, U(db, 'usr_1'), 'POST', '/matches/' + m.id + '/chat', { message: 'proof https://streamable.com/abc123' });
  assert.equal(m.case.evidence.length, 1); assert.equal(m.case.evidence[0].kind, 'streamable'); assert.equal(m.case.evidence[0].side, 'creator');
  m.disputeDeadlineAt = ago(1000); applyDeadlines(db, m);
  assert.equal(m.status, 'staff_review'); assert.ok(!m.winnerId);
  assert.ok(m.case.log.some((l) => l.type === 'proof_expired' && /Only Team A/.test(l.text)));
  applyDeadlines(db, m);
  assert.equal(m.case.log.filter((l) => l.type === 'proof_expired').length, 1, 'the proof expiry is handled once');
});

test('both Victory and nobody sends proof: rematch review, still no award', async () => {
  const db = seed(); const m = live(db);
  await report(db, 'usr_1', m, 'victory', 'score'); await report(db, 'usr_2', m, 'victory', 'score');
  m.disputeDeadlineAt = ago(1000); applyDeadlines(db, m);
  assert.equal(m.status, 'staff_review'); assert.equal(m.case.rematchReview, true); assert.ok(!m.winnerId);
});

test('both Defeat: a staff case, nothing paid', async () => {
  const db = seed(); const m = live(db);
  await report(db, 'usr_1', m, 'defeat'); await report(db, 'usr_2', m, 'defeat');
  assert.equal(m.status, 'staff_review'); assert.equal(m.case.kind, 'both_defeat');
  assert.equal(ledgerOf(db, m, 'match_prize').length, 0);
});

test('no result after 25 minutes: one case, IMPORTANT after 5 unclaimed minutes, a late result still counts', async () => {
  const db = seed(); const m = live(db, { startedAgo: 24 * MIN });
  applyDeadlines(db, m); assert.ok(!m.case, 'nothing before 25 minutes');
  m.startedAt = ago(26 * MIN); applyDeadlines(db, m);
  assert.equal(m.case.kind, 'no_result'); assert.equal(m.case.status, 'pending'); assert.equal(m.status, 'active', 'the match keeps going');
  const caseId = m.case.id, staffNotes = notes(db, 'usr_7', 'staff_dispute').length;
  applyDeadlines(db, m); applyDeadlines(db, m);
  assert.equal(m.case.id, caseId); assert.equal(notes(db, 'usr_7', 'staff_dispute').length, staffNotes, 'no duplicate case or notification');
  m.case.claimDeadlineAt = ago(1000); applyDeadlines(db, m);
  assert.equal(m.case.important, true);
  assert.equal(notes(db, 'usr_8', 'staff_dispute_urgent').length, 1, 'urgent notice to Moderators too');
  applyDeadlines(db, m);
  assert.equal(notes(db, 'usr_8', 'staff_dispute_urgent').length, 1, 'IMPORTANT is announced once');
  assert.equal(disputes.list(db).counts.important, 1);
  await report(db, 'usr_1', m, 'victory', 'score'); await report(db, 'usr_2', m, 'defeat');
  assert.equal(m.status, 'settled'); assert.equal(m.case.status, 'resolved'); assert.equal(m.case.important, false);
  assert.match(m.case.decision.reason, /matching team results/);
});

test('claims: one owner; Moderators join or take over; release; inactive staff released', async () => {
  const db = seed(); const m = live(db);
  await report(db, 'usr_1', m, 'defeat'); await report(db, 'usr_2', m, 'defeat');
  const sam = U(db, 'usr_7'), tia = U(db, 'usr_6'), mia = U(db, 'usr_8');
  assert.ok(disputes.claim(db, sam, m).ok); assert.equal(m.case.ownerId, sam.id); assert.equal(m.case.status, 'active');
  assert.match(disputes.claim(db, tia, m).error, /already claimed/, 'no second owner');
  assert.match(disputes.join(db, tia, m).error, /Moderators and Admins/);
  assert.ok(disputes.join(db, mia, m).ok); assert.equal(m.case.ownerId, sam.id, 'joining keeps the owner');
  assert.match(disputes.takeOver(db, tia, m).error, /higher-ranked/);
  assert.ok(disputes.takeOver(db, mia, m).ok); assert.equal(m.case.ownerId, mia.id); assert.ok(m.case.participants.includes(sam.id), 'Staff stays in the case');
  assert.match(disputes.resolve(db, sam, m, 'award_creator', 'clear proof').error, /handled by/, 'only the decision owner decides');
  assert.match(disputes.release(db, sam, m).error, /Only the owner/);
  assert.ok(disputes.release(db, mia, m).ok); assert.equal(m.case.status, 'pending'); assert.equal(m.case.ownerId, null);
  assert.ok(disputes.claim(db, tia, m).ok);
  m.case.ownerLastActiveAt = ago(11 * MIN); m.case.ownerAssignedAt = ago(11 * MIN);
  applyDeadlines(db, m);
  assert.equal(m.case.ownerId, null, 'an inactive owner is released');
  assert.ok(m.case.log.some((l) => l.type === 'staff_unavailable'));
  assert.ok(notes(db, 'usr_7', 'staff_dispute_urgent').length >= 1, 'everyone is told urgently');
  assert.ok(m.case.log.length > 5 && m.case.log.every((l) => l.at), 'history is kept with times');
});

test('staff never handle their own match, and a player in the match is never the decider', async () => {
  const db = seed(); const sam = U(db, 'usr_7');
  const m = _test.createMatch(db, sam, { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, entryCents: 100 }).match;
  m.joinerId = 'usr_2'; m.joinerPlayerIds = ['usr_2']; m.status = 'staff_review';
  disputes.openCase(db, m, 'both_defeat');
  assert.match(disputes.claim(db, sam, m).error, /play in/);
  const mia = U(db, 'usr_8');
  assert.match(disputes.claim(db, U(db, 'usr_6'), m).error, /ranked the same/, 'Staff cannot act on another Staff member');
  assert.ok(disputes.claim(db, mia, m).ok);
});

test('decision: the owner of the case resolves with a reason; prize released once; tournament-safe reconcile', async () => {
  const db = seed(); const m = live(db);
  await report(db, 'usr_1', m, 'victory', 'score'); await report(db, 'usr_2', m, 'victory', 'score');
  const sam = U(db, 'usr_7');
  assert.match(disputes.resolve(db, sam, m, 'award_joiner', 'no').error, /reason/);
  assert.ok(disputes.resolve(db, sam, m, 'award_joiner', 'Bravo showed the final screen').ok, 'an unowned case is claimed by the decider');
  assert.equal(m.status, 'settled'); assert.equal(m.winnerId, 'usr_2'); assert.equal(m.settledBy, 'staff');
  assert.equal(m.case.status, 'resolved'); assert.equal(m.case.decision.byUserId, sam.id);
  assert.ok(m.case.log.some((l) => l.type === 'prize_released'));
  assert.ok((db.auditLog || []).some((a) => a.action === 'dispute_resolved' && a.targetId === m.id));
  assert.match(disputes.resolve(db, sam, m, 'award_creator', 'changed my mind').error, /already decided/, 'staff cannot change a final decision');
  // Owner-only override afterwards, recorded on the case.
  const boss = U(db, 'usr_9');
  assert.ok(_test.changeMatchDecision(db, boss, m, 'award_creator', 'New video proof').ok);
  assert.equal(m.winnerId, 'usr_1'); assert.ok(m.case.log.some((l) => l.type === 'override'));
  assert.match(_test.staffDecideMatch(db, sam, m, 'award_joiner', 'again please').error || '', /Only the owner|ranked|not/);
});

test('no contest returns exactly the locked entries', async () => {
  const db = seed(); const m = live(db, { entry: 700 });
  const b1 = userBalance(db, 'usr_1'), b2 = userBalance(db, 'usr_2');
  await report(db, 'usr_1', m, 'defeat'); await report(db, 'usr_2', m, 'defeat');
  assert.ok(disputes.resolve(db, U(db, 'usr_8'), m, 'no_contest', 'Nobody can prove the result').ok);
  assert.equal(m.status, 'no_contest');
  assert.equal(userBalance(db, 'usr_1'), b1 + 700); assert.equal(userBalance(db, 'usr_2'), b2 + 700);
  assert.equal(_test.refund(db, m, 'again'), false, 'never refunded twice');
});

test('rematch: both Continue restarts the same match with no new entry and the prize pool kept', async () => {
  const db = seed(); const m = live(db, { entry: 400 });
  await report(db, 'usr_1', m, 'victory', 'score'); await report(db, 'usr_2', m, 'victory', 'score');
  const locks = ledgerOf(db, m, 'match_lock').length, sam = U(db, 'usr_7');
  assert.match(disputes.requireRematch(db, sam, m, 'x').error, /reason/);
  assert.ok(disputes.requireRematch(db, sam, m, 'Proof does not show the end').ok);
  assert.equal(m.case.status, 'rematch'); assert.equal(m.status, 'staff_review');
  let r = await call(db, U(db, 'usr_5'), 'POST', '/matches/' + m.id + '/rematch-vote', { vote: 'continue' });
  assert.match(r.msg, /Only team hosts/);
  await call(db, U(db, 'usr_1'), 'POST', '/matches/' + m.id + '/rematch-vote', { vote: 'continue' });
  r = await call(db, U(db, 'usr_1'), 'POST', '/matches/' + m.id + '/rematch-vote', { vote: 'refuse' });
  assert.match(r.msg, /already voted/);
  await call(db, U(db, 'usr_2'), 'POST', '/matches/' + m.id + '/rematch-vote', { vote: 'continue' });
  assert.equal(m.status, 'active'); assert.equal(m.reports.length, 0); assert.equal(m.rematchRound, 1);
  assert.equal(ledgerOf(db, m, 'match_lock').length, locks, 'no new entry fee');
  assert.equal(m.case.status, 'active', 'the case stays open with its owner');
  m.resultAvailableAt = ago(1000);
  await report(db, 'usr_1', m, 'defeat'); await report(db, 'usr_2', m, 'victory', 'score');
  assert.equal(m.status, 'settled'); assert.equal(m.winnerId, 'usr_2'); assert.equal(m.prizeCents, 720, 'the original 800 pool minus the 10% fee');
  assert.equal(m.case.status, 'resolved'); assert.ok(m.case.rematch.outcome === 'rematch');
});

test('rematch: Continue + Refuse gives the Continue side the win By Time', async () => {
  const db = seed(); const m = live(db);
  await report(db, 'usr_1', m, 'defeat'); await report(db, 'usr_2', m, 'defeat');
  disputes.requireRematch(db, U(db, 'usr_8'), m, 'Both said they lost');
  await call(db, U(db, 'usr_2'), 'POST', '/matches/' + m.id + '/rematch-vote', { vote: 'continue' });
  await call(db, U(db, 'usr_1'), 'POST', '/matches/' + m.id + '/rematch-vote', { vote: 'refuse' });
  assert.equal(m.status, 'settled'); assert.equal(m.winnerId, 'usr_2'); assert.equal(m.settledBy, 'rematch-refused');
  assert.equal(m.case.status, 'resolved'); assert.equal(m.case.decision.method, 'time');
});

test('rematch: both Refuse, or silence, goes back to staff (silence is never Refuse)', async () => {
  const db = seed(); const m = live(db);
  await report(db, 'usr_1', m, 'defeat'); await report(db, 'usr_2', m, 'defeat');
  disputes.requireRematch(db, U(db, 'usr_7'), m, 'Unclear proof');
  await call(db, U(db, 'usr_1'), 'POST', '/matches/' + m.id + '/rematch-vote', { vote: 'refuse' });
  await call(db, U(db, 'usr_2'), 'POST', '/matches/' + m.id + '/rematch-vote', { vote: 'refuse' });
  assert.notEqual(m.status, 'settled'); assert.equal(m.case.rematch.outcome, 'both_refused'); assert.equal(m.case.status, 'active');
  const db2 = seed(); const m2 = live(db2);
  await report(db2, 'usr_1', m2, 'defeat'); await report(db2, 'usr_2', m2, 'defeat');
  disputes.requireRematch(db2, U(db2, 'usr_7'), m2, 'Unclear proof');
  await call(db2, U(db2, 'usr_1'), 'POST', '/matches/' + m2.id + '/rematch-vote', { vote: 'continue' });
  m2.case.rematch.deadlineAt = ago(1000); applyDeadlines(db2, m2);
  assert.notEqual(m2.status, 'settled', 'one silent host does not lose the match');
  assert.equal(m2.case.rematch.outcome, 'no_vote');
  assert.ok(notes(db2, 'usr_7', 'staff_dispute_urgent').length >= 1, 'staff told');
  const late = await call(db2, U(db2, 'usr_2'), 'POST', '/matches/' + m2.id + '/rematch-vote', { vote: 'continue' });
  assert.match(late.msg, /no rematch vote/);
});

test('quick messages: Moderator Investigation Required marks the case and alerts every Moderator', async () => {
  const db = seed(); const m = live(db);
  await report(db, 'usr_1', m, 'defeat'); await report(db, 'usr_2', m, 'defeat');
  const r = await call(db, U(db, 'usr_7'), 'POST', '/admin/disputes/' + m.id + '/quick', { key: 'mod_required' });
  assert.match(r.msg, /Message sent/);
  assert.equal(m.case.status, 'mod_required');
  assert.ok(m.chat.some((x) => x.staff && /Moderator Investigation Required/.test(x.content)));
  assert.equal(notes(db, 'usr_8', 'staff_dispute_mod').length, 1);
  await call(db, U(db, 'usr_8'), 'POST', '/admin/disputes/' + m.id + '/join');
  assert.equal(m.case.ownerId, 'usr_8', 'with nobody owning it, joining claims it');
  for (const key of Object.keys(disputes.QUICK)) assert.ok(disputes.quickMessage(db, U(db, 'usr_8'), m, key).ok);
  assert.match(disputes.quickMessage(db, U(db, 'usr_1'), m, 'resolved').error, /Only staff/);
});

test('chat evidence: pictures and videos are checked, saved, private to players and staff', async () => {
  const db = seed(); const m = live(db);
  await report(db, 'usr_1', m, 'victory', 'score'); await report(db, 'usr_2', m, 'victory', 'score');
  const up = await call(db, U(db, 'usr_2'), 'POST', '/matches/' + m.id + '/chat', {}, { multipart: multipartBody({ message: 'here' }, [{ name: 'end.png', mime: 'image/png', data: PNG }, { name: 'clip.mp4', mime: 'video/mp4', data: MP4 }]) });
  assert.ok(!up.msg, 'upload accepted: ' + up.msg);
  const msg = m.chat[m.chat.length - 1];
  assert.equal(msg.attachments.length, 2); assert.deepEqual(msg.attachments.map((a) => a.kind), ['image', 'video']);
  for (const a of msg.attachments) createdFiles.push(path.join(DATA_DIR, 'uploads', a.storageName));
  assert.ok(createdFiles.every((f) => fs.existsSync(f)), 'files saved');
  assert.deepEqual(m.case.evidence.map((e) => e.kind).sort(), ['image', 'video']);
  const bad = await call(db, U(db, 'usr_1'), 'POST', '/matches/' + m.id + '/chat', {}, { multipart: multipartBody({}, [{ name: 'x.png', mime: 'image/png', data: Buffer.from('<script>') }]) });
  assert.match(bad.msg, /pictures|videos/i, 'a fake picture is refused');
  const big = await call(db, U(db, 'usr_1'), 'POST', '/matches/' + m.id + '/chat', {}, { multipart: multipartBody({}, [{ name: 'big.png', mime: 'image/png', data: Buffer.concat([PNG, Buffer.alloc(5 * 1024 * 1024)]) }]) });
  assert.match(big.msg, /5 MB/);
  const url = msg.attachments[0].url;
  const spectator = await call(db, U(db, 'usr_5'), 'GET', url);
  assert.equal(spectator.status, 404, 'spectators cannot open proof files');
  const staff = await call(db, U(db, 'usr_7'), 'GET', url);
  assert.equal(staff.status, 200);
  const live1 = await call(db, U(db, 'usr_5'), 'GET', '/matches/' + m.id + '/live');
  const seen = live1.json?.chat?.find((x) => x.id === msg.id);
  assert.ok(!seen || !seen.attachments.some((a) => a.url), 'spectators never get file links');
  // Staff can ask for more proof (a new 5-minute round) through the case page.
  const more = await call(db, U(db, 'usr_7'), 'POST', '/admin/matches/' + m.id + '/v9-action', { action: 'request_evidence', reason: 'Send the full round', back: 'case' });
  assert.match(more.location, /^\/admin\/disputes\//);
  assert.equal(m.status, 'disputed'); assert.equal(m.evidenceRound, 2); assert.equal(m.case.ownerId, 'usr_7');
});

test('penalties for false claims use the existing standings and permissions', async () => {
  const db = seed(); const m = live(db);
  await report(db, 'usr_1', m, 'victory', 'score'); await report(db, 'usr_2', m, 'victory', 'score');
  const r = await call(db, U(db, 'usr_7'), 'POST', '/admin/disputes/' + m.id + '/penalty', { userId: 'usr_2', kind: 'warning', reason: 'Claimed a win the video disproves' });
  assert.match(r.msg, /Penalty issued/);
  assert.equal(U(db, 'usr_2').accountStanding, 'warning'); assert.equal(m.case.penalties.length, 1);
  const r2 = await call(db, U(db, 'usr_7'), 'POST', '/admin/disputes/' + m.id + '/penalty', { userId: 'usr_2', kind: 'restricted', reason: 'Second false claim today' });
  assert.match(r2.msg, /does not include/, 'Staff without Suspend and ban cannot restrict');
  const r3 = await call(db, U(db, 'usr_8'), 'POST', '/admin/disputes/' + m.id + '/penalty', { userId: 'usr_2', kind: 'restricted', reason: 'Second false claim today' });
  assert.match(r3.msg, /Penalty issued/); assert.equal(U(db, 'usr_2').accountStanding, 'restricted');
});

test('case penalties follow the same conflict rules as every other case tool', async () => {
  // A Moderator who plays in the match cannot penalise her opponent.
  const db = seed(), mia = U(db, 'usr_8');
  const m = _test.createMatch(db, mia, { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, entryCents: 100 }).match;
  m.joinerId = 'usr_1'; m.joinerPlayerIds = ['usr_1']; m.status = 'staff_review';
  disputes.openCase(db, m, 'both_defeat');
  const r = await call(db, mia, 'POST', '/admin/disputes/' + m.id + '/penalty', { userId: 'usr_1', kind: 'restricted', reason: 'False victory claim' });
  assert.match(r.msg, /play in/); assert.equal(U(db, 'usr_1').accountStanding, 'good'); assert.equal((m.case.penalties || []).length, 0);
  // Staff cannot penalise anyone in a match where another player is ranked the same or higher.
  const db2 = seed();
  const m2 = _test.createMatch(db2, U(db2, 'usr_1'), { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, entryCents: 100 }).match;
  m2.joinerId = 'usr_8'; m2.joinerPlayerIds = ['usr_8']; m2.status = 'staff_review';
  disputes.openCase(db2, m2, 'both_defeat');
  const r2 = await call(db2, U(db2, 'usr_7'), 'POST', '/admin/disputes/' + m2.id + '/penalty', { userId: 'usr_1', kind: 'warning', reason: 'False victory claim' });
  assert.match(r2.msg, /ranked the same/); assert.equal(U(db2, 'usr_1').accountStanding, 'good');
  const r3 = await call(db2, U(db2, 'usr_9'), 'POST', '/admin/disputes/' + m2.id + '/penalty', { userId: 'usr_1', kind: 'warning', reason: 'False victory claim' });
  assert.match(r3.msg, /Penalty issued/, 'the Admin can'); assert.equal(U(db2, 'usr_1').accountStanding, 'warning');
});

test('a staff call open at the result deadline becomes a staff case instead of a win', async () => {
  const db = seed(); const m = live(db);
  await report(db, 'usr_1', m, 'victory', 'score');
  v9.callStaff(db, m, U(db, 'usr_2'), { reason: 'cheating', details: 'They used exploits' });
  m.reportAnswerBy = ago(1000); applyDeadlines(db, m);
  assert.equal(m.status, 'staff_review'); assert.equal(m.case.kind, 'staff_call'); assert.ok(!m.winnerId);
});

test('timers are stored timestamps and survive a restart', async () => {
  const db = seed(); const m = live(db);
  await report(db, 'usr_1', m, 'victory', 'score'); await report(db, 'usr_2', m, 'victory', 'score');
  m.disputeDeadlineAt = ago(1000); m.case.claimDeadlineAt = ago(1000);
  const restarted = JSON.parse(JSON.stringify(db)); const m2 = restarted.matches.find((x) => x.id === m.id);
  applyDeadlines(restarted, m2);
  assert.equal(m2.status, 'staff_review'); assert.equal(m2.case.important, true);
});

test('matches already waiting for staff get a case; a case closes whoever decides the match', async () => {
  const db = seed(); const m = live(db); m.status = 'staff_review';
  applyDeadlines(db, m); assert.equal(m.case.kind, 'review');
  const boss = U(db, 'usr_9');
  assert.ok(_test.staffDecideMatch(db, boss, m, 'award_creator', 'Checked the replay').ok);
  assert.equal(m.case.status, 'resolved'); assert.equal(m.case.decision.byUserId, boss.id);
});

test('Admin → Matches decides an open case only as its decider (claim, owner or a higher-ranked take-over)', async () => {
  const db = seed(); const m = live(db);
  await report(db, 'usr_1', m, 'victory', 'score'); await report(db, 'usr_2', m, 'victory', 'score');
  for (const id of ['usr_7', 'usr_8']) U(db, id).permissionOverrides = { grant: ['match_control'], deny: [] };
  assert.ok(disputes.claim(db, U(db, 'usr_6'), m).ok);
  const decide = (d, who, mm, outcome) => call(d, U(d, who), 'POST', '/admin/matches/' + mm.id + '/decide', { outcome, reason: 'Bravo sent better proof' });
  for (const outcome of ['award_joiner', 'cancel']) {
    const r = await decide(db, 'usr_7', m, outcome);
    assert.match(r.msg, /handled by @StaffTia/, 'another Staff member owns the case: ' + outcome);
    assert.equal(m.status, 'disputed'); assert.ok(!m.case.decision); assert.equal(m.case.ownerId, 'usr_6');
  }
  const r = await decide(db, 'usr_8', m, 'award_joiner');
  assert.match(r.msg, /Win given/);
  assert.equal(m.status, 'settled'); assert.equal(m.winnerId, 'usr_2');
  assert.equal(m.case.ownerId, 'usr_8', 'the Moderator took the case over first'); assert.equal(m.case.decision.byUserId, 'usr_8');
  // An unowned case is claimed by the staff member who decides it.
  const db2 = seed(); const m2 = live(db2);
  await report(db2, 'usr_1', m2, 'victory', 'score'); await report(db2, 'usr_2', m2, 'victory', 'score');
  U(db2, 'usr_7').permissionOverrides = { grant: ['match_control'], deny: [] };
  assert.match((await decide(db2, 'usr_7', m2, 'award_creator')).msg, /Win given/);
  assert.equal(m2.case.ownerId, 'usr_7'); assert.equal(m2.case.decision.byUserId, 'usr_7'); assert.equal(m2.case.status, 'resolved');
});

test('tournament matches: a dispute holds the bracket; only the decision moves it', async () => {
  const db = seed(); const m = live(db);
  m.tournamentId = 'trn_test'; m.source = 'tournament';
  await report(db, 'usr_1', m, 'victory', 'score'); await report(db, 'usr_2', m, 'victory', 'score');
  assert.equal(m.status, 'disputed'); assert.ok(!m.ratingApplied, 'no rating change while disputed');
  m.disputeDeadlineAt = ago(1000); applyDeadlines(db, m);
  assert.equal(m.status, 'staff_review', 'no automatic winner in a tournament either');
  assert.ok(disputes.resolve(db, U(db, 'usr_8'), m, 'award_creator', 'Clear final screenshot').ok);
  assert.equal(m.status, 'settled'); assert.equal(m.winnerId, 'usr_1');
});

test('Admin → Match Disputes pages draw categories, IMPORTANT highlight and the case details', async () => {
  const db = seed(); const m = live(db, { startedAgo: 26 * MIN });
  applyDeadlines(db, m); m.case.claimDeadlineAt = ago(1000); applyDeadlines(db, m);
  const list = await call(db, U(db, 'usr_7'), 'GET', '/admin/disputes');
  assert.equal(list.status, 200);
  for (const text of ['Pending', 'Active', 'Moderator Required', 'Rematch Required', 'Resolved', 'IMPORTANT — MUST REVIEW', 'is-important', 'Claim']) assert.ok(list.body.includes(text), 'list shows ' + text);
  const page = await call(db, U(db, 'usr_7'), 'GET', '/admin/disputes/' + m.id);
  for (const text of ['Activity log', 'Evidence', 'Match chat', 'Submitted results', 'Request Moderator', 'Quick messages', 'Require rematch', 'Resolve']) assert.ok(page.body.includes(text), 'case page shows ' + text);
  const player = await call(db, U(db, 'usr_1'), 'GET', '/admin/disputes');
  assert.equal(player.status, 403, 'players cannot open the staff pages');
  const claim = await call(db, U(db, 'usr_7'), 'POST', '/admin/disputes/' + m.id + '/claim');
  assert.match(claim.msg, /You now handle/); assert.equal(m.case.important, false, 'claiming stops the escalation');
});

test('the match room shows Victory/Defeat pop-ups, the reported winner and the dispute state', async () => {
  const db = seed(); const m = live(db);
  let room = await call(db, U(db, 'usr_1'), 'GET', '/matches/' + m.id);
  for (const text of ['data-open-dialog="victoryDialog"', 'How did you win?', 'By Score', 'By Time', 'Confirm Defeat?', 'Your opponent will win. This cannot be undone. If this was a mistake, open a support ticket.', 'Confirm Defeat']) assert.ok(room.body.includes(text), 'room shows ' + text);
  assert.ok(!room.body.includes('We won') && !room.body.includes('They won'), 'old buttons are gone');
  await report(db, 'usr_1', m, 'victory', 'score');
  room = await call(db, U(db, 'usr_2'), 'GET', '/matches/' + m.id);
  assert.ok(room.body.includes('REPORTED WINNER') && room.body.includes('The other team'), 'the reported winner is shown while waiting');
  await report(db, 'usr_2', m, 'victory', 'score');
  room = await call(db, U(db, 'usr_2'), 'GET', '/matches/' + m.id);
  assert.ok(room.body.includes('Dispute · send your proof') && room.body.includes('mr-attach'), 'proof instructions and the attach button');
});

test('an unanswered no-show claim: ordinary matches keep the automatic win, tournament matches wait for staff', async () => {
  // Ordinary (non-tournament) match: unchanged behaviour.
  const db = seed(); const m = live(db);
  m.autoStarted = true;
  m.noShowClaim = { byUserId: 'usr_1', at: ago(4 * MIN), answerBy: ago(1000), answeredAt: null, resolvedAt: null };
  applyDeadlines(db, m);
  assert.equal(m.status, 'settled'); assert.equal(m.winnerId, 'usr_1', 'the claiming side wins an ordinary match');
  // The same claim in a tournament match goes to a staff case and nobody is paid or advanced.
  const db2 = seed(); const t = live(db2);
  t.autoStarted = true; t.tournamentId = 'trn_x'; t.source = 'tournament';
  t.noShowClaim = { byUserId: 'usr_1', at: ago(4 * MIN), answerBy: ago(1000), answeredAt: null, resolvedAt: null };
  const payouts = ledgerOf(db2, t, 'match_payout').length;
  applyDeadlines(db2, t); applyDeadlines(db2, t);
  assert.equal(t.status, 'staff_review'); assert.ok(!t.winnerId);
  assert.equal(t.case.kind, 'no_show'); assert.equal(ledgerOf(db2, t, 'match_payout').length, payouts, 'nothing paid');
  assert.ok(notes(db2, 'usr_9', 'staff_dispute').length >= 1 && notes(db2, 'usr_2').some((n) => /Staff will decide/.test(n.message)), 'staff and players are told');
});

test('a regular match whose host posts no server link for 7 minutes alerts staff once, and nothing else changes', async () => {
  const alerts = (db) => (db.notifications || []).filter((n) => n.title === 'Host link missing');
  const dbEarly = seed(); live(dbEarly, { startedAgo: 6 * MIN });
  assert.equal(v9.regularHostLinkWatch(dbEarly), false, 'not before 7 minutes');
  const dbLink = seed(); live(dbLink, { startedAgo: 9 * MIN }).hostServerUrl = 'https://www.roblox.com/share?code=abc123&type=Server';
  assert.equal(v9.regularHostLinkWatch(dbLink), false, 'not when the link is posted');
  const dbTrn = seed(); Object.assign(live(dbTrn, { startedAgo: 9 * MIN }), { tournamentId: 'trn_x', source: 'tournament' });
  assert.equal(v9.regularHostLinkWatch(dbTrn), false, 'tournament matches have their own alert');
  const db = seed(); const m = live(db, { startedAgo: 7 * MIN + 5000 });
  const before = { status: m.status, creatorId: m.creatorId, startedAt: m.startedAt };
  assert.equal(v9.regularHostLinkWatch(db), true);
  assert.ok(alerts(db).length >= 1 && alerts(db).every((n) => n.href === '/matches/' + m.id && /@Alpha/.test(n.message)), 'staff alerted, naming the host (the creator)');
  assert.ok(notes(db, 'usr_7').some((n) => n.title === 'Host link missing'), 'support staff are told');
  assert.ok((m.events || []).some((e) => e.type === 'host_link_missing'), 'the players see it in the match');
  const count = alerts(db).length;
  assert.equal(v9.regularHostLinkWatch(db), false); assert.equal(alerts(db).length, count, 'only once');
  assert.deepEqual({ status: m.status, creatorId: m.creatorId, startedAt: m.startedAt }, before, 'no forfeit, no new host, no timer change');
});

test('ready timer (4 minutes): an unready joining side is removed, refunded and the match reopens', async () => {
  const readyMatch = (db, readyIds) => {
    const a = U(db, 'usr_1'), b = U(db, 'usr_2');
    const m = _test.createMatch(db, a, { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, entryCents: 500 }).match;
    m.joinerId = b.id; m.joinerPlayerIds = [b.id]; m.status = 'ready'; m.readyUserIds = readyIds; m.readyExpiresAt = ago(1000);
    appendLedger(db, { legacySeed: true, userId: b.id, amountCents: -500, type: 'match_lock', matchId: m.id, note: 'Entry locked' });
    return m;
  };
  assert.equal(defaultDb().settings.readyTimeoutSeconds, 240, '4 minutes by default');
  const old = defaultDb(); old.settings.readyTimeoutSeconds = 600; normalizeDb(old); assert.equal(old.settings.readyTimeoutSeconds, 240, 'the old 10-minute default moves to 4');
  const kept = defaultDb(); kept.settings.readyTimeoutSeconds = 300; normalizeDb(kept); assert.equal(kept.settings.readyTimeoutSeconds, 300, 'a value staff chose stays');
  // The joiner never pressed Ready: removed, entry back, match open again for someone else.
  const db = seed(); const m = readyMatch(db, ['usr_1']);
  const bravoBefore = require('../lib/store').userBalance(db, 'usr_2'), expiresBefore = m.openExpiresAt;
  assert.equal(applyDeadlines(db, m), true);
  assert.equal(m.status, 'waiting', 'the match is open again'); assert.ok(!m.joinerId && !m.joinerPlayerIds.length && !m.readyExpiresAt, 'the joiner is removed');
  assert.equal(require('../lib/store').userBalance(db, 'usr_2'), bravoBefore + 500, 'the removed player gets their entry back');
  assert.ok(ledgerOf(db, m, 'match_lock').some((e) => e.userId === 'usr_1') && !ledgerOf(db, m, 'match_refund').some((e) => e.userId === 'usr_1'), 'the host\'s entry stays locked');
  assert.equal(m.openExpiresAt, expiresBefore, 'joining and removal never change the host\'s match time');
  assert.ok(!m.staffCall, 'no staff call');
  assert.ok(notes(db, 'usr_1').some((n) => n.title === 'Opponent removed') && notes(db, 'usr_2').some((n) => n.title === 'Removed from the match'), 'both are told');
  assert.ok(!(m.events || []).some((e) => /Bravo/.test(e.text || '')), 'the removed player is not named to the host');
  assert.equal(require('../lib/progression').reliability(db, 'usr_2').noShows, 1, 'counts as a no-show');
  assert.equal(applyDeadlines(db, m), false, 'nothing more happens');
  // A new opponent can join; the host can still cancel before the start.
  const join = await call(db, U(db, 'usr_3'), 'POST', '/matches/' + m.id + '/join');
  assert.equal(m.joinerId, 'usr_3', 'someone else can join: ' + (join.msg || ''));
  // The joining side was ready but the host was not: nothing happens; the player who joined can
  // leave (entry back, no no-show) and the host's match stays open until its time runs out.
  const db2 = seed(); const m2 = readyMatch(db2, ['usr_2']);
  const before2 = db2.ledger.length;
  assert.equal(applyDeadlines(db2, m2), false); assert.equal(m2.status, 'ready'); assert.equal(db2.ledger.length, before2, 'nothing refunded');
  let room = await call(db2, U(db2, 'usr_2'), 'GET', '/matches/' + m2.id);
  assert.ok(/>Leave match<\/button>/.test(room.body) && !/>Cancel before start</.test(room.body), 'the player who joined sees Leave match');
  room = await call(db2, U(db2, 'usr_1'), 'GET', '/matches/' + m2.id);
  assert.ok(/>Cancel before start<\/button>/.test(room.body) && !/>Leave match</.test(room.body), 'the host sees Cancel before start');
  const bravo2 = require('../lib/store').userBalance(db2, 'usr_2');
  const left = await call(db2, U(db2, 'usr_2'), 'POST', '/matches/' + m2.id + '/cancel-before-start');
  assert.equal(m2.status, 'waiting', 'the host\'s match stays open: ' + (left.msg || '')); assert.ok(!m2.joinerId);
  assert.equal(require('../lib/store').userBalance(db2, 'usr_2'), bravo2 + 500, 'the player who left gets their entry back');
  assert.ok(ledgerOf(db2, m2, 'match_lock').some((e) => e.userId === 'usr_1') && !ledgerOf(db2, m2, 'match_refund').some((e) => e.userId === 'usr_1'), 'the host\'s entry stays locked');
  assert.equal(require('../lib/progression').reliability(db2, 'usr_2').noShows, 0, 'leaving is not a no-show');
  // The host's match time also runs during a ready check: not started when it runs out → refund.
  const db5 = seed(); const m5 = readyMatch(db5, ['usr_2']); m5.createdAt = ago(25 * MIN); if (m5.openExpiresAt) m5.openExpiresAt = ago(5 * MIN);
  applyDeadlines(db5, m5); assert.equal(m5.status, 'cancelled', 'the match ends when its time runs out');
  assert.ok(ledgerOf(db5, m5, 'match_refund').some((e) => e.userId === 'usr_1') && ledgerOf(db5, m5, 'match_refund').some((e) => e.userId === 'usr_2'), 'everyone is refunded');
  // The host cancels the whole match.
  const db6 = seed(); const m6 = readyMatch(db6, ['usr_2']); m6.readyExpiresAt = ago(-60000);
  await call(db6, U(db6, 'usr_1'), 'POST', '/matches/' + m6.id + '/cancel-before-start');
  assert.equal(m6.status, 'cancelled', 'the host cancels the match');
  // New tournaments start matches right away by default (no ready check); the switch stays.
  const form = require('../lib/tournamenthtml').settingsForm(db6, null);
  assert.ok(/name="autoStartMatches" value="1" checked/.test(form), 'Start matches right away is ticked for a new tournament');
  // A challenge has no open slot: cancelled and refunded, as before.
  const db3 = seed(); const m3 = readyMatch(db3, ['usr_1']); m3.invitedUserId = 'usr_2'; m3.challenge = true;
  applyDeadlines(db3, m3); assert.equal(m3.status, 'cancelled');
  // Tournament matches keep their own flow.
  const db4 = seed(); const m4 = readyMatch(db4, ['usr_1']); m4.tournamentId = 'trn_x'; m4.source = 'tournament';
  applyDeadlines(db4, m4); assert.equal(m4.status, 'cancelled', 'tournament ready expiry is unchanged');
});

test('Leave after the ready timer ended counts the no-show first, as Ready and Join do', async () => {
  const readyMatch = (db, expires) => {
    const m = _test.createMatch(db, U(db, 'usr_1'), { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, entryCents: 500 }).match;
    m.joinerId = 'usr_2'; m.joinerPlayerIds = ['usr_2']; m.status = 'ready'; m.readyUserIds = ['usr_1']; m.readyExpiresAt = expires;
    appendLedger(db, { legacySeed: true, userId: 'usr_2', amountCents: -500, type: 'match_lock', matchId: m.id, note: 'Entry locked' });
    return m;
  };
  const leave = (db, m) => call(db, U(db, 'usr_2'), 'POST', '/matches/' + m.id + '/cancel-before-start');
  // The timer ended 2 seconds ago and nothing has run applyDeadlines yet.
  const db = seed(), m = readyMatch(db, ago(2000)), bravo = userBalance(db, 'usr_2');
  assert.match((await leave(db, m)).msg, /can no longer be cancelled/);
  assert.equal(m.status, 'waiting'); assert.ok(!m.joinerId);
  assert.equal(require('../lib/progression').reliability(db, 'usr_2').noShows, 1, 'counts as a no-show');
  assert.ok((db.auditLog || []).some((a) => a.action === 'match_ready_kick' && a.targetId === m.id) && !(db.auditLog || []).some((a) => a.action === 'match_left_before_start'));
  assert.equal(userBalance(db, 'usr_2'), bravo + 500, 'the entry still comes back');
  // Leaving before the timer ends is still a plain leave.
  const db2 = seed(), m2 = readyMatch(db2, ahead(5000));
  assert.match((await leave(db2, m2)).msg, /You left/);
  assert.equal(require('../lib/progression').reliability(db2, 'usr_2').noShows, 0, 'leaving in time is not a no-show');
});

test('Join Server: this match\'s own valid link for its players; red and disabled without one', async () => {
  const room = async (db, m, who) => (await call(db, U(db, who), 'GET', '/matches/' + m.id)).body;
  const joinBox = (html) => (/<div class="mr-join[\s\S]*?(?:<\/p><\/div>|hidden><\/div>)/.exec(html) || [''])[0];
  // No link yet: red, disabled, says who it is waiting for (the host is told to post it).
  const db = seed(); const m = live(db);
  let box = joinBox(await room(db, m, 'usr_2'));
  assert.ok(/class="mr-join is-missing"/.test(box) && /<button class="button primary mr-join-btn" type="button" disabled aria-disabled="true">/.test(box) && /Waiting for @Alpha to post the server link/.test(box) && !/href=/.test(box), 'no link: disabled and explained');
  assert.ok(/You are the host: post your Roblox private server link/.test(joinBox(await room(db, m, 'usr_1'))), 'the host is told to post it');
  // A valid link: Join Server opens exactly this match's link; Copy link is secondary.
  m.hostServerUrl = 'https://www.roblox.com/games/1001?privateServerLinkCode=MATCHONE01';
  const other = live(seed()); other.hostServerUrl = 'https://www.roblox.com/games/1001?privateServerLinkCode=MATCHTWO02';
  db.matches.push(other); other.creatorId = 'usr_3'; other.creatorPlayerIds = ['usr_3']; other.joinerId = 'usr_4'; other.joinerPlayerIds = ['usr_4'];
  const html = await room(db, m, 'usr_2'); box = joinBox(html);
  assert.ok(/<a class="button primary mr-join-btn" href="https:\/\/www\.roblox\.com\/games\/1001\?privateServerLinkCode=MATCHONE01" target="_blank" rel="noopener noreferrer">/.test(box), 'Join Server is this match\'s link');
  assert.ok(/data-server-copy="https:\/\/www\.roblox\.com\/games\/1001\?privateServerLinkCode=MATCHONE01"/.test(box) && /button secondary mr-join-copy/.test(box), 'Copy link is secondary');
  assert.ok(!html.includes('MATCHTWO02'), 'never another match\'s server');
  assert.ok(/<a href="roblox:\/\/placeId=1001&amp;linkCode=MATCHONE01">Open in the Roblox app<\/a>/.test(box), 'Roblox app link for this match\'s private server');
  assert.equal((html.match(/mr-join-btn/g) || []).length, 1, 'one Join Server button (the Host server tab no longer repeats it for players)');
  // A stored link that is not a Roblox https link is never offered.
  for (const bad of ['javascript:alert(1)', 'https://evil.example.com/games/1', 'http://www.roblox.com/games/1', 'https://user:pw@www.roblox.com/games/1', 'not a link']) {
    m.hostServerUrl = bad; box = joinBox(await room(db, m, 'usr_2'));
    assert.ok(/is-missing/.test(box) && /No valid server link/.test(box) && !/href=/.test(box), 'invalid link refused: ' + bad);
  }
  m.hostServerUrl = 'https://www.roblox.com/share?code=abc123&type=Server';
  box = joinBox(await room(db, m, 'usr_2'));
  assert.ok(/href="https:\/\/www\.roblox\.com\/share\?code=abc123&amp;type=Server"/.test(box) && !/roblox:\/\//.test(box), 'share link: Join Server, no app link');
  m.hostServerUrl = 'https://www.roblox.com/users/1/profile';
  assert.ok(/is-missing/.test(joinBox(await room(db, m, 'usr_2'))), 'a saved Roblox page that is not a server is not offered');
  m.hostServerUrl = 'https://www.roblox.com/share?code=abc123&type=Server';
  // Only the players: staff watching keep the link in the Host server tab, others see nothing.
  const staffView = await room(db, m, 'usr_7');
  assert.ok(!/class="mr-join[ "]/.test(staffView) && !/mr-join-btn/.test(staffView) && /Join host server/.test(staffView), 'staff: no Join Server box, link still in the Host server tab');
  // Not before an opponent joined, not after the match ended, not for a tournament match without a host.
  m.status = 'waiting'; { const w = await room(db, m, 'usr_1'); assert.ok(!/class="mr-join[ "]/.test(w) && !/Use Join Server/.test(w), 'not while waiting for an opponent'); }
  m.status = 'settled'; assert.ok(!/class="mr-join[ "]/.test(await room(db, m, 'usr_2')), 'not after the match');
  m.status = 'active'; assert.ok(/class="mr-join"/.test(await room(db, m, 'usr_2')), 'shown while live');
  { const live = await room(db, m, 'usr_2'); const at = live.indexOf('class="mr-join-top"'); assert.ok(at > 0 && at < live.indexOf('class="mr-progress') && at < live.indexOf('class="mr-teams"') && !/class="mr-next-actions">[^]*?class="mr-join[ "]/.test(live.slice(live.indexOf('id="match-controls"'))), 'Join Server sits at the top of the room, above the progress line and the teams, not in the bottom controls'); }
  Object.assign(m, { tournamentId: 'trn_x', source: 'tournament', hostUserId: null });
  assert.ok(!/class="mr-join[ "]/.test(await room(db, m, 'usr_2')), 'not for a tournament match without a picked host');
  Object.assign(m, { hostUserId: 'usr_1', hostServerUrl: 'https://www.roblox.com/games/1001?privateServerLinkCode=TRNHOST01' });
  assert.ok(/class="mr-join"[\s\S]*href="https:\/\/www\.roblox\.com\/games\/1001\?privateServerLinkCode=TRNHOST01"/.test(await room(db, m, 'usr_2')), 'a tournament match with its picked host and link');
  delete m.tournamentId; delete m.source; delete m.hostUserId;
  assert.equal(m.status, 'active', 'rendering changes nothing');
});

test('review fixes: an invalid saved link still alerts; How it works opens like the other Legal tabs', async () => {
  const db2 = seed(); const m2 = live(db2, { startedAgo: 8 * MIN }); m2.hostServerUrl = 'https://ro.blox.com/Ebh5?af_dp=x';
  assert.equal(v9.regularHostLinkWatch(db2), true, 'a saved link that is not a valid server link counts as missing');
  const onboarding = require('../lib/onboarding'), countries = require('../lib/countries');
  assert.ok(onboarding.setupAllowed('/how-it-works') && countries.siteAllowedPath('/how-it-works'), 'How it works opens like the other Legal tabs');
});

// ---- Bug fixes (match area) ----
const heldOf = (db, m, uid) => 0 - db.ledger.filter((e) => e.matchId === m.id && e.userId === uid && ['match_lock', 'match_refund'].includes(e.type)).reduce((s, e) => s + e.amountCents, 0);
const ledgerTotal = (db) => db.ledger.reduce((s, e) => s + Number(e.amountCents || 0), 0);

test('a 2v2 side that left before the start and joins again pays every entry again', async () => {
  const db = seed(), a = U(db, 'usr_1'), totalBefore = ledgerTotal(db);
  const m = _test.createMatch(db, a, { mode: '2v2', region: 'EU', ruleset: 'Standard', firstTo: 5, entryCents: 1000, platformPreference: 'both', visibility: 'public', spectatorVisible: '1', rosterChoice: 'team_a|usr_2', teammateEntry: 'split' }).match;
  const go = (who, what, body = {}) => call(db, U(db, who), 'POST', '/matches/' + m.id + '/' + what, body);
  assert.match((await go('usr_3', 'join', { rosterChoice: 'team_b|usr_4' })).msg, /Joined/);
  await go('usr_4', 'ready');
  assert.equal(heldOf(db, m, 'usr_4'), 1000, 'the teammate pays on Ready');
  assert.match((await go('usr_3', 'cancel-before-start')).msg, /You left/);
  assert.equal(heldOf(db, m, 'usr_4'), 0, 'entry returned when the side leaves');
  assert.equal(_test.hasEntryLock(db, m.id, 'usr_4'), false, 'a returned entry no longer counts as paid');
  assert.match((await go('usr_3', 'join', { rosterChoice: 'team_b|usr_4' })).msg, /Joined/);
  await go('usr_4', 'ready');
  for (const uid of ['usr_1', 'usr_2', 'usr_3']) await go(uid, 'ready');
  assert.equal(m.status, 'active');
  assert.deepEqual(['usr_1', 'usr_2', 'usr_3', 'usr_4'].map((uid) => heldOf(db, m, uid)), [1000, 1000, 1000, 1000], 'every player pays their own entry');
  assert.equal(_test.settle(db, m, 'usr_1', 'players', 'test'), true);
  assert.deepEqual([m.prizeCents, m.feeCents], [3600, 400]);
  assert.equal(ledgerTotal(db), totalBefore, 'entries, prize and fee balance: no Tokens created or lost');
});

test('a public match with spectators off can be opened by a possible opponent while it waits', async () => {
  const db = seed(), a = U(db, 'usr_1');
  const m = _test.createMatch(db, a, { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, entryPreset: 'free', platformPreference: 'both', visibility: 'public' }).match;
  assert.equal(m.spectatorVisible, false);
  let r = await call(db, U(db, 'usr_2'), 'GET', '/matches/' + m.id);
  assert.equal(r.status, 200); assert.match(r.body, /Join match/);
  r = await call(db, U(db, 'usr_2'), 'GET', '/matches/' + m.id + '/live');
  assert.equal(r.status, 200);
  assert.match((await call(db, U(db, 'usr_2'), 'POST', '/matches/' + m.id + '/join', {})).msg, /Joined/);
  r = await call(db, U(db, 'usr_3'), 'GET', '/matches/' + m.id);
  assert.equal(r.status, 403, 'once it has an opponent, spectators off keeps watchers out');
  r = await call(db, U(db, 'usr_3'), 'GET', '/matches/' + m.id + '/live');
  assert.equal(r.status, 403);
  const p = _test.createMatch(db, U(db, 'usr_4'), { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, entryPreset: 'free', platformPreference: 'both', visibility: 'private' }).match;
  assert.equal((await call(db, U(db, 'usr_5'), 'GET', '/matches/' + p.id)).status, 403, 'a private match still needs its code');
});

test('staff who play cannot close the staff call in their match, nor over a player of their rank', async () => {
  const db = seed(), a = U(db, 'usr_1');
  const m = _test.createMatch(db, a, { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: 5, entryCents: 500 }).match;
  m.joinerId = 'usr_7'; m.joinerPlayerIds = ['usr_7'];
  appendLedger(db, { legacySeed: true, userId: 'usr_7', amountCents: -500, type: 'match_lock', matchId: m.id, note: 'Entry locked' });
  m.status = 'active'; m.startedAt = ago(3 * MIN); m.resultAvailableAt = ago(MIN); m.readyUserIds = ['usr_1', 'usr_7'];
  await report(db, 'usr_7', m, 'victory', 'score');
  assert.equal(m.status, 'confirming');
  await call(db, a, 'POST', '/matches/' + m.id + '/call-staff', { reason: 'cheating', details: 'They used exploits all game' });
  assert.equal(m.staffCall.open, true);
  let r = await call(db, U(db, 'usr_7'), 'POST', '/matches/' + m.id + '/staff-call/close');
  assert.match(r.msg, /match you play in/); assert.equal(m.staffCall.open, true);
  r = await call(db, U(db, 'usr_6'), 'POST', '/matches/' + m.id + '/staff-call/close');
  assert.match(r.msg, /ranked the same as you or higher/); assert.equal(m.staffCall.open, true);
  assert.ok(!(await call(db, U(db, 'usr_7'), 'GET', '/matches/' + m.id)).body.includes('/staff-call/close'), 'no Close staff call button for staff who play');
  assert.ok((await call(db, U(db, 'usr_8'), 'GET', '/matches/' + m.id)).body.includes('/staff-call/close'), 'other staff still get it');
  m.reportAnswerBy = ago(1000);
  applyDeadlines(db, m);
  assert.equal(m.status, 'staff_review', 'the open call sends the match to staff, the one-sided report does not win');
  assert.equal(m.winnerId || null, null);
  r = await call(db, U(db, 'usr_8'), 'POST', '/matches/' + m.id + '/staff-call/close');
  assert.match(r.msg, /Staff call closed/); assert.equal(m.staffCall.open, false);
});

test('Call staff while staff are already called follows the chat rules', async () => {
  const db = seed(), m = live(db), b = U(db, 'usr_2');
  await call(db, U(db, 'usr_1'), 'POST', '/matches/' + m.id + '/call-staff', { reason: 'cheating', details: 'They used exploits all game' });
  assert.equal(m.staffCall.open, true);
  const mine = () => (m.chat || []).filter((x) => x.userId === 'usr_2').length;
  b.chatRestrictedUntil = ahead(60 * MIN);
  for (let i = 0; i < 3; i++) assert.match((await call(db, b, 'POST', '/matches/' + m.id + '/call-staff', { reason: 'other', details: 'restricted message ' + i })).msg, /restricted/);
  assert.equal(mine(), 0, 'nothing is posted while the chat is restricted');
  b.chatRestrictedUntil = null;
  for (let i = 0; i < 8; i++) await call(db, b, 'POST', '/matches/' + m.id + '/call-staff', { reason: 'other', details: 'more details ' + i });
  assert.equal(mine(), 6, 'at most 6 messages per 10 seconds, as in the chat');
});

test('Quick Match sends the request, so a cash-prize Quick Match passes the country check', async () => {
  const fa = require('../lib/financeAdmin'), journal = require('../lib/journal'), terms = require('../lib/terms');
  const saved = { active: fa.realMoneyActive, edge: process.env.CF_EDGE_SECRET };
  process.env.CF_EDGE_SECRET = 'smoke-edge-secret-0123456789abcdef';
  fa.realMoneyActive = () => true; // stands in for "real money is switched on"
  try {
    const db = seed(); db.settings.finance.legacyTokensUsable = false;
    journal.post(db, { kind: 'test_owner_capital', lines: [{ account: 'provider:testpay:settled', currency: 'USD', amount: 1000000 }, { account: 'equity:owner_capital', currency: 'USD', amount: -1000000 }] });
    journal.post(db, { kind: 'test_cash', lines: [{ account: 'provider:testpay:settled', currency: 'USD', amount: 5000 }, { account: 'player:usr_1:cash:available', currency: 'USD', amount: -5000 }] });
    db.settings.countries = { byCountry: { US: { cash_match: true } } };
    const a = U(db, 'usr_1'); a.residency = { code: 'US' };
    const headers = { 'x-tokenblox-edge': process.env.CF_EDGE_SECRET, 'cf-ipcountry': 'US' };
    terms.accept(db, a, 'cash', { headers, socket: {} });
    a.lastMatchSettings = { mode: '1v1', region: 'EU', ruleset: 'Standard', firstTo: '5', entryCents: 500, free: false, platformPreference: 'both', strictPlatformLock: false, visibility: 'public', spectatorVisible: true, rosterChoice: null };
    const blocked = await call(db, a, 'POST', '/matches/quick', {});
    assert.match(blocked.msg, /confirm your country/, 'control: without a verified country the check refuses');
    const r = await call(db, a, 'POST', '/matches/quick', {}, { headers });
    assert.match(r.msg, /Quick Match created/);
    const m = db.matches.find((x) => x.creatorId === a.id && x.status === 'waiting');
    assert.equal(m && m.prizeCurrency, 'USD');
  } finally {
    fa.realMoneyActive = saved.active;
    if (saved.edge === undefined) delete process.env.CF_EDGE_SECRET; else process.env.CF_EDGE_SECRET = saved.edge;
  }
});

test('joining a free 2v2 ignores Cover, and its join form has no Split / Cover choice', async () => {
  const db = seed(), a = U(db, 'usr_1');
  const base = { mode: '2v2', region: 'EU', ruleset: 'Standard', firstTo: 5, platformPreference: 'both', visibility: 'public', spectatorVisible: '1', rosterChoice: 'team_a|usr_2' };
  const m = _test.createMatch(db, a, { ...base, entryPreset: 'free' }).match;
  const page = await call(db, U(db, 'usr_3'), 'GET', '/matches/' + m.id);
  assert.match(page.body, /name="rosterChoice"/); assert.ok(!/name="teammateEntry"/.test(page.body), 'no Split / Cover on a free match');
  assert.match((await call(db, U(db, 'usr_3'), 'POST', '/matches/' + m.id + '/join', { rosterChoice: 'team_b|usr_4', teammateEntry: 'cover' })).msg, /Joined/);
  assert.equal(Object.keys(m.coveredBy || {}).length, 0, 'nobody is covered');
  assert.ok(!(m.events || []).some((e) => e.type === 'cover'));
  assert.ok(!(db.notifications || []).some((n) => n.userId === 'usr_4' && /entry is covered/i.test(n.title)));
  const db2 = seed(), paid = _test.createMatch(db2, U(db2, 'usr_1'), { ...base, entryCents: 100 }).match;
  assert.match((await call(db2, U(db2, 'usr_3'), 'GET', '/matches/' + paid.id)).body, /name="teammateEntry"/, 'a paid 2v2 still offers it');
});

test('a refused chat upload leaves no file behind', async () => {
  const db = seed(), m = live(db), dir = path.join(DATA_DIR, 'uploads');
  const files = () => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);
  const before = files();
  const send = (fields) => call(db, U(db, 'usr_1'), 'POST', '/matches/' + m.id + '/chat', {}, { multipart: multipartBody(fields, [{ name: 'proof.png', mime: 'image/png', data: PNG }]) });
  assert.match((await send({ message: 'x'.repeat(600) })).msg, /1–500 characters/);
  assert.deepEqual(files(), before, 'too long: nothing written');
  for (let i = 0; i < 6; i++) await call(db, U(db, 'usr_1'), 'POST', '/matches/' + m.id + '/chat', { message: 'message ' + i });
  assert.match((await send({ message: 'one more' })).msg, /Slow down/);
  assert.deepEqual(files(), before, 'slow down: nothing written');
});

(async () => {
  let failed = 0;
  for (const [name, fn] of tests) {
    try { await fn(); } catch (err) { failed++; console.error('✗ ' + name + '\n  ' + (err.stack || err.message).split('\n').slice(0, 9).join('\n  ')); }
  }
  for (const f of createdFiles) fs.rmSync(f, { force: true });
  if (failed) { console.error(failed + ' of ' + tests.length + ' dispute tests failed'); process.exit(1); }
  console.log('TokenBlox match results & disputes smoke tests passed (' + tests.length + ' tests)');
})();
