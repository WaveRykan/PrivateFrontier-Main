'use strict';
// Ban appeals (lib/appeals.js), tested on the real server.js with the preview dummy data inside a
// throwaway folder: the signed appeal sign-in, the public /appeal page (blocked accounts and
// Discord bans), the bot API (outbox, review card link, ban check, staff decisions through the
// linked account's Suspend and ban permission, unban results, delivery), Admin → Ban appeals,
// rank and own-appeal rules, the re-appeal wait and the audit log.
// No network, never touches data/db.json.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');

const APP = path.join(__dirname, '..');
const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-appeals-smoke-'));
const PORT = 3900 + Math.floor(Math.random() * 900);
const BOT_KEY = 'appeals-smoke-bot-key-0123456789';
const LEDGER = 'appeals-smoke-ledger-' + Date.now();
process.env.LEDGER_SECRET = LEDGER; // the test signs appeal cookies with the server's key
let child = null;

function cleanup() {
  if (child && !child.killed) child.kill();
  const link = path.join(SANDBOX, 'node_modules');
  try { fs.unlinkSync(link); } catch { try { fs.rmdirSync(link); } catch {} }
  try { fs.rmSync(SANDBOX, { recursive: true, force: true }); } catch {}
}
process.on('exit', cleanup);

for (const item of ['server.js', 'package.json', 'lib', 'public']) fs.cpSync(path.join(APP, item), path.join(SANDBOX, item), { recursive: true });
fs.mkdirSync(path.join(SANDBOX, 'data'), { recursive: true });
fs.symlinkSync(path.join(APP, 'node_modules'), path.join(SANDBOX, 'node_modules'), 'junction');

const lib = (name) => require(path.join(SANDBOX, 'lib', name));
const store = lib('store.js');
const dbFile = path.resolve(store.DB_FILE);
assert.ok(dbFile.startsWith(SANDBOX + path.sep), 'the test must only ever write inside its sandbox');
const { db, sessions } = require(path.join(APP, 'preview', 'seed.js'))(SANDBOX);
const { createSession } = lib('auth.js');
const appeals = lib('banAppeals.js');
const security = lib('security.js');
const byName = (name) => db.users.find((u) => u.username === name);

// Halcyon's account is blocked, Orbit's is suspended (and signed in), Kaiju is fine.
const halcyon = byName('Halcyon'), orbit = byName('Orbit'), kaiju = byName('Kaiju');
const owner = byName('PF_Admin'), sentinel = byName('Sentinel'), warden = byName('Warden');
Object.assign(halcyon, { bannedAt: new Date().toISOString(), banReason: 'Alt accounts' });
Object.assign(orbit, { accountStanding: 'suspended', standingReason: 'Abuse in chat', standingSetAt: new Date().toISOString() });
sessions.orbit = createSession(db, orbit.id, {});
sessions.warden = createSession(db, warden.id, {});
const overseer = { ...JSON.parse(JSON.stringify(sentinel)), id: 'usr_f0000000000000000007', username: 'Overseer', displayName: 'Overseer', discordId: '900000000000000987', accountStanding: 'suspended', standingReason: 'Abusing staff tools', standingSetAt: new Date().toISOString() };
const keeper = { ...JSON.parse(JSON.stringify(warden)), id: 'usr_f0000000000000000008', username: 'Keeper', displayName: 'Keeper', discordId: '900000000000000986', permissionOverrides: { grant: ['suspend_ban'], deny: ['disputes'] } };
db.users.push(overseer, keeper);
sessions.keeper = createSession(db, keeper.id, {});
fs.writeFileSync(dbFile, JSON.stringify(db, null, 2));

const OUTSIDER = '300000000000000001'; // banned from Discord, never signed in to TokenBlox
const NOT_BANNED = '300000000000000002';
const key = () => security.derivedKey('ban-appeal-identity-v1');
const appealCookie = (discordUserId, discordUsername = 'someone') => 'pf_appeal=' + appeals.signIdentity(key(), { discordUserId, discordUsername });

function request(method, pathname, { who = null, cookie = null, form = null, json = null, bot = false } = {}) {
  return new Promise((resolve, reject) => {
    const body = form ? new URLSearchParams(form).toString() : json ? JSON.stringify(json) : null;
    const cookies = [who ? 'pf_session=' + sessions[who] : '', cookie || ''].filter(Boolean).join('; ');
    const req = http.request({
      host: '127.0.0.1', port: PORT, method, path: pathname,
      headers: {
        ...(cookies ? { cookie: cookies } : {}),
        ...(bot ? { authorization: 'Bearer ' + BOT_KEY } : {}),
        ...(form ? { 'content-type': 'application/x-www-form-urlencoded', origin: 'http://127.0.0.1:' + PORT } : {}),
        ...(json ? { 'content-type': 'application/json' } : {}),
        ...(body ? { 'content-length': Buffer.byteLength(body) } : {})
      }
    }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => { let data = null; try { data = JSON.parse(text); } catch {} resolve({ status: res.statusCode, headers: res.headers, body: text, data }); });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}
const bot = (method, pathname, json) => request(method, pathname, { bot: true, json: json || (method === 'POST' ? {} : null) });
const readDb = () => JSON.parse(fs.readFileSync(dbFile, 'utf8'));
const appealIn = (id) => (readDb().banAppealCases || []).find((a) => a.id === id);
const appealsOf = (discordId) => (readDb().banAppealCases || []).filter((a) => a.discordUserId === discordId);
const msgOf = (r) => decodeURIComponent((String(r.headers.location || '').match(/msg=([^&#]*)/) || [])[1] || '').replace(/\+/g, ' ');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let checks = 0;
function check(label, fn) { checks++; try { fn(); } catch (err) { err.message = label + ': ' + err.message; throw err; } }

(async () => {
  // ---- A. the signed appeal identity ----
  const token = appeals.signIdentity(key(), { discordUserId: OUTSIDER, discordUsername: 'outsider' });
  check('a signed identity reads back', () => assert.equal(appeals.readIdentity(key(), token)?.discordUserId, OUTSIDER));
  check('a changed identity is refused', () => {
    const [body, mac] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ d: NOT_BANNED, u: 'x', e: Date.now() + 60000 })).toString('base64url');
    assert.equal(appeals.readIdentity(key(), forged + '.' + mac), null);
    assert.equal(appeals.readIdentity(key(), body + '.' + mac.slice(0, -2) + 'AA'), null);
  });
  check('an expired identity is refused', () => assert.equal(appeals.readIdentity(key(), token, Date.now() + (appeals.IDENTITY_MAX_AGE_S + 5) * 1000), null));

  child = spawn(process.execPath, ['server.js'], {
    cwd: SANDBOX, stdio: ['ignore', 'ignore', 'pipe'],
    env: { PATH: process.env.PATH, NODE_ENV: 'development', PORT: String(PORT), BOT_API_KEY: BOT_KEY, LEDGER_SECRET: LEDGER, PF_QUIET_SECURITY_LOG: '1', PF_TEST_NO_COOLDOWNS: '1', DISCORD_CLIENT_ID: '700000000000000002', DISCORD_CLIENT_SECRET: 'appeals-smoke-secret', DISCORD_GUILD_ID: '600000000000000001', DISCORD_REDIRECT_URI: 'http://127.0.0.1:' + PORT + '/auth/discord/callback' }
  });
  let errors = '';
  child.stderr.on('data', (d) => { errors += d; });
  for (let i = 0; i < 300; i++) { const r = await request('GET', '/healthz').catch(() => null); if (r?.status === 200) break; await sleep(100); }

  // ---- B. the public page ----
  let r = await request('GET', '/appeal');
  check('guests see the Discord sign-in for appeals', () => { assert.equal(r.status, 200); assert.match(r.body, /Sign in with Discord to appeal/); assert.match(r.body, /href="\/auth\/discord\/appeal"/); });
  // The guest shell's script turns every POST form into "Login Required" (public/app.js), so the
  // appeal page must be a standalone page.
  check('the appeal page is not a guest-shell page', () => assert.doesNotMatch(r.body, /data-guest="1"/));
  r = await request('GET', '/auth/discord/appeal');
  check('the appeal sign-in asks Discord for identify only', () => {
    const to = new URL(r.headers.location);
    assert.equal(to.searchParams.get('scope'), 'identify');
    assert.match(to.searchParams.get('state'), /^appeal\./);
    assert.match(String(r.headers['set-cookie']), /pf_oauth_state=appeal\./);
  });
  r = await request('POST', '/appeal', { form: { kind: 'discord', statement: 'x'.repeat(40) } });
  check('no appeal without the signed identity', () => { assert.equal(r.status, 303); assert.match(msgOf(r), /expired/); assert.equal((readDb().banAppealCases || []).length, 0); });
  r = await request('POST', '/appeal', { cookie: 'pf_appeal=' + token.split('.')[0] + '.forged', form: { kind: 'discord', statement: 'x'.repeat(40) } });
  check('a forged identity cookie is refused', () => { assert.match(msgOf(r), /expired/); assert.equal((readDb().banAppealCases || []).length, 0); });

  // Halcyon (blocked account): both kinds are offered.
  const halc = appealCookie(halcyon.discordId, 'halcyon');
  r = await request('GET', '/appeal', { cookie: halc });
  check('a blocked player sees the form with both kinds', () => { assert.match(r.body, /value="website"/); assert.match(r.body, /value="discord"/); assert.match(r.body, /Account blocked/); });
  r = await request('POST', '/appeal', { cookie: halc, form: { kind: 'website', statement: 'too short', requestKey: 'k1' } });
  check('a short statement is refused', () => assert.match(msgOf(r), /at least 30/));
  const statement = 'I was flagged for alt accounts but this is my only account, my brother plays from the same house.';
  r = await request('POST', '/appeal', { cookie: halc, form: { kind: 'website', statement, extra: 'Check my match history.', requestKey: 'k2' } });
  const halcAppeal = appealsOf(halcyon.discordId)[0];
  check('the appeal is stored with the account ban', () => {
    assert.match(msgOf(r), /sent/);
    assert.equal(halcAppeal.status, 'pending'); assert.equal(halcAppeal.kind, 'website'); assert.equal(halcAppeal.source, 'website');
    assert.equal(halcAppeal.userId, halcyon.id); assert.equal(halcAppeal.websiteBan.type, 'blocked'); assert.equal(halcAppeal.websiteBan.reason, 'Alt accounts');
  });
  await request('POST', '/appeal', { cookie: halc, form: { kind: 'website', statement, requestKey: 'k2' } });
  check('a resent form makes no second appeal', () => assert.equal(appealsOf(halcyon.discordId).length, 1));
  r = await request('POST', '/appeal', { cookie: halc, form: { kind: 'website', statement, requestKey: 'k3' } });
  check('one open appeal per kind', () => { assert.match(msgOf(r), /already/); assert.equal(appealsOf(halcyon.discordId).length, 1); });

  // An outsider banned from Discord (no account): only a Discord appeal makes sense.
  const outsider = appealCookie(OUTSIDER, 'outsider');
  r = await request('POST', '/appeal', { cookie: outsider, form: { kind: 'website', statement, requestKey: 'o1' } });
  check('no account appeal without a blocked account', () => assert.match(msgOf(r), /not blocked or suspended/));
  await request('POST', '/appeal', { cookie: outsider, form: { kind: 'discord', statement, requestKey: 'o2' } });
  const outAppeal = appealsOf(OUTSIDER)[0];
  check('a Discord ban appeal from someone without an account', () => { assert.equal(outAppeal.kind, 'discord'); assert.equal(outAppeal.userId, null); });
  await request('POST', '/appeal', { cookie: appealCookie(NOT_BANNED, 'free'), form: { kind: 'discord', statement, requestKey: 'n1' } });
  const freeAppeal = appealsOf(NOT_BANNED)[0];

  // Orbit (suspended, signed in): appeals from the Discord panel through the bot.
  r = await bot('POST', '/api/bot/appeals/create', { discordUserId: orbit.discordId, discordUsername: 'orbit', kind: 'website', statement, requestKey: 'discord:ix1' });
  const orbitAppeal = r.data?.appeal;
  check('the Discord panel creates an account appeal', () => { assert.equal(r.status, 200); assert.equal(appealIn(orbitAppeal.id).source, 'discord'); assert.equal(appealIn(orbitAppeal.id).websiteBan.type, 'suspended'); });
  r = await bot('POST', '/api/bot/appeals/create', { discordUserId: kaiju.discordId, kind: 'website', statement, requestKey: 'discord:ix2' });
  check('a player in good standing cannot appeal from Discord', () => { assert.equal(r.status, 400); assert.match(r.data.message, /not blocked/); });
  r = await request('POST', '/api/bot/appeals/create', { json: { discordUserId: OUTSIDER, kind: 'discord', statement } });
  check('the bot API needs the bot key', () => assert.equal(r.status, 401));

  // ---- C. bot outbox, review cards and ban checks ----
  r = await bot('GET', '/api/bot/appeals/outbox');
  const item = (id) => r.data.items.find((i) => i.appeal.id === id);
  check('the outbox has every new appeal; Discord ones are checked before staff see them', () => {
    for (const id of [halcAppeal.id, orbitAppeal.id]) assert.ok(item(id)?.needsCard, id);
    for (const id of [outAppeal.id, freeAppeal.id]) { assert.equal(item(id).needsCheck, true); assert.equal(item(id).needsCard, false); assert.equal(item(id).newLog.length, 0); }
    assert.equal(item(halcAppeal.id).needsCheck, false);
    assert.equal(item(halcAppeal.id).newLog[0].action, 'submitted');
    const firstRest = r.data.items.findIndex((i) => !i.needsCheck && !i.needsUnban);
    assert.ok(firstRest > 0 && r.data.items.slice(firstRest).every((i) => !i.needsCheck && !i.needsUnban), 'ban checks and unbans come first');
  });
  check('staff who can decide are told on the website', () => {
    const d = readDb(), seen = (u) => d.notifications.some((n) => n.userId === u.id && /appeal/i.test(n.title) && /\/admin\/ban-appeals#/.test(n.href || ''));
    assert.ok(seen(sentinel), 'Sentinel is told'); assert.ok(!seen(overseer), 'a suspended Moderator is not'); assert.ok(!seen(warden), 'staff without Suspend and ban are not');
  });
  r = await bot('POST', '/api/bot/appeals/' + halcAppeal.id + '/link', { channelId: '710000000000000003', messageId: '730000000000000001' });
  check('a review card links once', () => assert.equal(r.status, 200));
  r = await bot('POST', '/api/bot/appeals/' + halcAppeal.id + '/link', { channelId: '710000000000000003', messageId: '730000000000000002' });
  check('a second card is a duplicate', () => assert.equal(r.status, 409));
  await bot('POST', '/api/bot/appeals/' + halcAppeal.id + '/delivered', { version: appealIn(halcAppeal.id).discord.version, loggedThrough: 1 });
  r = await bot('GET', '/api/bot/appeals/outbox');
  check('a delivered card leaves the outbox', () => assert.ok(!r.data.items.some((i) => i.appeal.id === halcAppeal.id)));

  r = await bot('POST', '/api/bot/appeals/' + outAppeal.id + '/decide', { decision: 'approved', reviewerDiscordId: sentinel.discordId, reason: 'Looks fine' });
  check('a Discord ban appeal cannot be approved before the ban is confirmed', () => { assert.equal(r.status, 400); assert.match(r.data.message, /not confirmed/); });
  await bot('POST', '/api/bot/appeals/' + outAppeal.id + '/ban-check', { error: 'Missing Permissions' });
  check('an unreadable ban list is tried again later', () => { assert.equal(appealIn(outAppeal.id).status, 'pending'); assert.equal(appealIn(outAppeal.id).discordBan.banned, null); });
  await bot('POST', '/api/bot/appeals/' + outAppeal.id + '/ban-check', { banned: true, reason: 'Spamming invites' });
  await bot('POST', '/api/bot/appeals/' + freeAppeal.id + '/ban-check', { banned: false });
  check('the ban check is recorded; no ban closes the appeal', () => {
    assert.equal(appealIn(outAppeal.id).discordBan.banned, true);
    assert.equal(appealIn(freeAppeal.id).status, 'closed');
  });
  r = await bot('GET', '/api/bot/appeals/outbox');
  check('a confirmed Discord ban gets its card; a closed "not banned" one never reaches the review room', () => {
    assert.equal(r.data.items.find((i) => i.appeal.id === outAppeal.id).needsCard, true);
    const free = r.data.items.find((i) => i.appeal.id === freeAppeal.id);
    assert.ok(!free || (!free.needsCard && free.newLog.length === 0));
  });
  r = await request('POST', '/appeal', { cookie: appealCookie(NOT_BANNED, 'free'), form: { kind: 'discord', statement, requestKey: 'n2' } });
  check('after "no ban found" a new Discord appeal waits an hour', () => { assert.match(msgOf(r), /No Discord server ban was found.*minutes/); assert.equal(appealsOf(NOT_BANNED).length, 1); });
  r = await bot('POST', '/api/bot/appeals/' + outAppeal.id + '/decide', { decision: 'approved', reviewerDiscordId: overseer.discordId, reason: 'Approving from the card.' });
  check('a suspended Moderator cannot decide from the Discord card', () => { assert.equal(r.status, 403); assert.match(r.data.message, /Suspend and ban permission/); assert.equal(appealIn(outAppeal.id).status, 'pending'); });
  check('nor on the website rules themselves', () => { const d = readDb(); assert.match(appeals.decideProblem(d, d.banAppealCases.find((x) => x.id === outAppeal.id), d.users.find((u) => u.id === overseer.id), 'approved'), /blocked or suspended/); });
  r = await bot('POST', '/api/bot/support/create', { discordId: '300000000000000009', discordUsername: 'asker', category: 'general', details: 'How do tournaments work?', requestKey: 'discord:ixsusp01' });
  const askId = r.data?.request?.id;
  r = await bot('POST', '/api/bot/support/' + askId + '/claim', { discordId: overseer.discordId });
  check('a suspended Moderator cannot claim a ticket from Discord either', () => { assert.ok(askId); assert.equal(r.status, 403); assert.ok(!readDb().supportRequests.find((x) => x.id === askId).claimedByDiscordId); });
  r = await bot('POST', '/api/bot/support/' + askId + '/claim', { discordId: sentinel.discordId });
  check('an active Moderator still can', () => assert.equal(r.status, 200, r.body));

  // ---- D. staff decisions ----
  r = await bot('POST', '/api/bot/appeals/' + halcAppeal.id + '/decide', { decision: 'approved', reviewerDiscordId: warden.discordId, reason: 'ok then' });
  check('a Discord staff role alone cannot decide (Warden has no Suspend and ban)', () => assert.equal(r.status, 403));
  r = await bot('POST', '/api/bot/appeals/' + halcAppeal.id + '/decide', { decision: 'approved', reviewerDiscordId: '399999999999999999', reason: 'ok then' });
  check('an unknown Discord user cannot decide', () => assert.equal(r.status, 403));
  r = await bot('POST', '/api/bot/appeals/' + halcAppeal.id + '/decide', { decision: 'approved', reviewerDiscordId: sentinel.discordId, reason: '' });
  check('a decision needs a reason', () => { assert.equal(r.status, 400); assert.match(r.data.message, /reason/); });
  r = await bot('POST', '/api/bot/appeals/' + halcAppeal.id + '/decide', { decision: 'approved', reviewerDiscordId: sentinel.discordId, reason: 'Household confirmed by match history.' });
  let after = readDb(), h = after.users.find((u) => u.id === halcyon.id), a = after.banAppealCases.find((x) => x.id === halcAppeal.id);
  check('approving an account appeal unblocks the account', () => {
    assert.equal(r.status, 200); assert.equal(a.status, 'approved'); assert.equal(a.decision.via, 'discord'); assert.equal(a.decision.byUserId, sentinel.id);
    assert.equal(h.bannedAt, null); assert.equal(h.banReason, null);
    assert.ok(after.auditLog.some((e) => e.action === 'ban_appeal_approved' && e.targetId === a.id && e.reason === 'Household confirmed by match history.'));
    assert.ok(after.notifications.some((n) => n.userId === halcyon.id && /appeal approved/i.test(n.title)));
  });
  r = await bot('POST', '/api/bot/appeals/' + halcAppeal.id + '/decide', { decision: 'rejected', reviewerDiscordId: owner.discordId, reason: 'Changed my mind' });
  check('a decided appeal cannot be decided again', () => { assert.equal(r.status, 400); assert.match(r.data.message, /already/); });
  r = await bot('GET', '/api/bot/appeals/outbox');
  check('the decision goes back out: card update, log lines and the DM', () => {
    const it = r.data.items.find((i) => i.appeal.id === halcAppeal.id);
    assert.ok(it.needsCard && it.needsDm); assert.ok(it.newLog.some((l) => l.action === 'approved'));
  });
  await bot('POST', '/api/bot/appeals/' + halcAppeal.id + '/delivered', { version: appealIn(halcAppeal.id).discord.version, loggedThrough: appealIn(halcAppeal.id).log.length, notified: true });
  check('delivered marks the card, the log and the DM', () => { const x = appealIn(halcAppeal.id); assert.ok(x.notifiedAt); assert.equal(x.discord.loggedThrough, x.log.length); assert.equal(x.discord.deliveredVersion, x.discord.version); });

  // Website decisions: Admin → Appeals → Ban appeals (match appeals stay on /admin/appeals).
  r = await request('GET', '/admin/ban-appeals', { who: 'admin' });
  check('the owner sees Admin → Appeals → Ban appeals', () => { assert.equal(r.status, 200); assert.match(r.body, new RegExp(outAppeal.id)); assert.match(r.body, /href="\/admin\/appeals"/); assert.match(r.body, /aria-current="page">Ban appeals</); });
  r = await request('GET', '/admin/appeals', { who: 'admin' });
  check('Admin → Appeals keeps match appeals and links the Ban appeals tab', () => { assert.equal(r.status, 200); assert.match(r.body, /Match appeals/); assert.match(r.body, /href="\/admin\/ban-appeals"/); assert.doesNotMatch(r.body, /Block and suspension appeals/); });
  r = await request('GET', '/admin/appeals', { who: 'keeper' });
  check('staff with Suspend and ban but no match decisions are sent to the Ban appeals tab', () => { assert.equal(r.status, 303); assert.equal(r.headers.location, '/admin/ban-appeals'); });
  r = await request('GET', '/admin/ban-appeals', { who: 'keeper' });
  check('and can open it', () => { assert.equal(r.status, 200); assert.match(r.body, new RegExp(outAppeal.id)); });
  r = await request('GET', '/admin/ban-appeals', { who: 'warden' });
  check('staff without Suspend and ban cannot open it', () => assert.notEqual(r.status, 200));
  r = await request('POST', '/admin/ban-appeals/' + outAppeal.id + '/decide', { who: 'admin', form: { decision: 'approved', reason: 'One-time spam, apologised.' } });
  check('the owner approves a Discord ban appeal: unban requested', () => { assert.match(msgOf(r), /approved/i); assert.equal(appealIn(outAppeal.id).unban.state, 'pending'); });
  r = await bot('GET', '/api/bot/appeals/outbox');
  check('the unban is in the outbox and the DM waits for it', () => { const it = r.data.items.find((i) => i.appeal.id === outAppeal.id); assert.ok(it.needsUnban); assert.equal(it.needsDm, false); });
  await bot('POST', '/api/bot/appeals/' + outAppeal.id + '/unban-result', { error: 'Missing Permissions' });
  check('a failed unban is retried later', () => { const u = appealIn(outAppeal.id).unban; assert.equal(u.state, 'pending'); assert.ok(u.nextAt); });
  r = await bot('GET', '/api/bot/appeals/outbox');
  check('not before the retry time', () => assert.ok(!r.data.items.find((i) => i.appeal.id === outAppeal.id)?.needsUnban));
  await bot('POST', '/api/bot/appeals/' + outAppeal.id + '/unban-result', { ok: true });
  check('a done unban is logged and audited', () => {
    const x = appealIn(outAppeal.id); assert.equal(x.unban.state, 'done'); assert.ok(x.log.some((l) => l.action === 'unbanned'));
    assert.ok(readDb().auditLog.some((e) => e.action === 'ban_appeal_unbanned' && e.targetId === outAppeal.id));
  });
  r = await request('GET', '/appeal', { cookie: outsider });
  check('the person sees the decision and its reason', () => { assert.match(r.body, /Approved/); assert.match(r.body, /One-time spam, apologised\./); assert.match(r.body, /You have been unbanned/); });

  // Reject Orbit's appeal: the suspension stays, and a new one waits 7 days.
  r = await request('POST', '/admin/ban-appeals/' + orbitAppeal.id + '/decide', { who: 'admin', form: { decision: 'rejected', reason: 'Repeated abuse, see chat log.' } });
  check('a rejection keeps the suspension', () => { assert.equal(appealIn(orbitAppeal.id).status, 'rejected'); assert.equal(readDb().users.find((u) => u.id === orbit.id).accountStanding, 'suspended'); });
  r = await bot('POST', '/api/bot/appeals/create', { discordUserId: orbit.discordId, kind: 'website', statement, requestKey: 'discord:ix3' });
  check('after a rejection the same kind waits', () => { assert.equal(r.status, 400); assert.match(r.data.message, /again in 7 days/); });

  // The moderator who banned someone from the Discord server (the bot's own /ban record) never
  // decides that appeal; another one can.
  const BANNED_BY_MOD = '300000000000000004';
  await request('POST', '/appeal', { cookie: appealCookie(BANNED_BY_MOD, 'fourth'), form: { kind: 'discord', statement, requestKey: 'm1' } });
  const modBan = appealsOf(BANNED_BY_MOD)[0];
  await bot('POST', '/api/bot/appeals/' + modBan.id + '/ban-check', { banned: true, reason: 'Toxic', bannedByDiscordId: sentinel.discordId });
  r = await bot('POST', '/api/bot/appeals/' + modBan.id + '/decide', { decision: 'approved', reviewerDiscordId: sentinel.discordId, reason: 'I was too harsh there.' });
  check('the moderator who placed the Discord ban cannot decide its appeal', () => { assert.equal(r.status, 400); assert.match(r.data.message, /You banned this person/); assert.equal(appealIn(modBan.id).discordBan.bannedByDiscordId, sentinel.discordId); });
  r = await bot('POST', '/api/bot/appeals/' + modBan.id + '/decide', { decision: 'rejected', reviewerDiscordId: owner.discordId, reason: 'The chat logs show repeated abuse.' });
  check('another staff member can', () => { assert.equal(r.status, 200); assert.equal(appealIn(modBan.id).status, 'rejected'); });

  // Staff never decide their own appeal, nor one of someone ranked at or above them.
  r = await bot('POST', '/api/bot/appeals/create', { discordUserId: sentinel.discordId, discordUsername: 'sentinel', kind: 'discord', statement, requestKey: 'discord:ix4' });
  const own = r.data.appeal;
  await bot('POST', '/api/bot/appeals/' + own.id + '/ban-check', { banned: true });
  const toldAbout = (u, id) => readDb().notifications.filter((n) => n.userId === u.id && (n.href || '').endsWith('#' + id)).length;
  check('a Discord appeal from a staff account is told only to staff ranked above them', () => { assert.equal(toldAbout(owner, own.id), 1); assert.equal(toldAbout(keeper, own.id), 0, 'Keeper (Staff) cannot act on a Moderator'); });
  r = await bot('POST', '/api/bot/appeals/' + own.id + '/ban-check', { banned: true });
  check('a repeated ban confirmation changes nothing and tells nobody again', () => { assert.equal(r.status, 200); assert.equal(toldAbout(owner, own.id), 1); assert.equal(appealIn(own.id).log.filter((l) => l.action === 'ban_checked').length, 1); });
  r = await bot('POST', '/api/bot/appeals/' + own.id + '/decide', { decision: 'approved', reviewerDiscordId: sentinel.discordId, reason: 'It was me, let me in' });
  check('nobody decides their own appeal', () => { assert.equal(r.status, 400); assert.match(r.data.message, /own appeal/); });
  check('a moderator cannot decide the appeal of an equal or higher rank', () => {
    const d = readDb(); const ap = d.banAppealCases.find((x) => x.id === own.id);
    const otherMod = { ...d.users.find((u) => u.id === sentinel.id), id: 'usr_f0000000000000000009', discordId: '900000000000000989' };
    assert.match(appeals.decideProblem(d, ap, otherMod, 'approved'), /ranked below you/);
  });
  check('every appeal step is in the audit log', () => {
    const actions = new Set(readDb().auditLog.filter((e) => e.targetType === 'ban_appeal').map((e) => e.action));
    for (const want of ['ban_appeal_submitted', 'ban_appeal_approved', 'ban_appeal_rejected', 'ban_appeal_closed', 'ban_appeal_unbanned']) assert.ok(actions.has(want), want);
  });

  // The blocked and suspended pages point to the appeal page.
  r = await request('GET', '/matches', { who: 'orbit' });
  check('a suspended player is shown the appeal link', () => { assert.equal(r.status, 403); assert.match(r.body, /href="\/appeal"/); });

  check('no server errors', () => assert.doesNotMatch(errors, /TypeError|ReferenceError|Unhandled/));
  console.log('ban appeals smoke passed (' + checks + ' checks)');
  process.exit(0);
})().catch((err) => { console.error('ban appeals smoke FAILED:', err.stack || err.message); process.exit(1); });

