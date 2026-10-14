'use strict';
// Staff role permissions (owner request, October 2026): "can view" next to "can manage" per role,
// owner-only management, and Preview as role. The existing roles, ranks, permissions and checks are
// unchanged; these checks prove the defaults stay the same, view-only pages refuse every change on
// the server, nobody but the owner can change permissions or preview, nobody can grant owner-only
// permissions, and a preview is read-only and never changes the owner's account.
//
//   Part A (in memory): lib/roles.js and lib/rolePreview.js.
//   Part B (HTTP, the real server.js in a throw-away folder): pages, refused requests, escalation
//   attempts, audit entries, preview start / browse / refusals / expiry / exit.
//
//   node scripts/role-permissions-smoke.js
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');

process.env.LEDGER_SECRET = process.env.LEDGER_SECRET || 'role-permissions-ledger-key-0123456789ab';
process.env.PF_QUIET_SECURITY_LOG = '1';
delete process.env.NODE_ENV;

const APP = path.join(__dirname, '..');
const store = require('../lib/store');
const roles = require('../lib/roles');
const rolePreview = require('../lib/rolePreview');

let checks = 0;
const ok = (c, m) => { assert.ok(c, m); checks++; };
const eq = (a, b, m) => { assert.deepEqual(a, b, m); checks++; };
const DAY = 86400000;
const person = (n, username, extra = {}) => ({ id: 'usr_00000000000000' + String(n).padStart(2, '0'), username, displayName: username, discordId: '96000000000000' + String(n).padStart(4, '0'), accountStanding: 'good', connections: { roblox: { connected: true, userId: String(80000 + n), username: username + 'RBX' } }, onboarding: { completedAt: new Date(Date.now() - 30 * DAY).toISOString() }, notificationPreferences: {}, createdAt: new Date(Date.now() - 40 * DAY).toISOString(), ...extra });
const OWNER = person(1, 'Boss', { isAdmin: true, staffRole: 'owner' });
const STAFF = person(2, 'Stafford', { isAdmin: true, staffRole: 'admin' });
const MOD = person(3, 'Moddy', { isAdmin: true, staffRole: 'mod' });
const PLAYER = person(11, 'Alpha');
const GIFT_CODE = 'VIEWTEST-AB12-CD34';

(async () => {
  // ---------------- A. in memory ----------------
  {
    const db = store.defaultDb();
    db.users = [structuredClone(OWNER), structuredClone(STAFF), structuredClone(MOD), structuredClone(PLAYER)];
    store.normalizeDb(db);
    const U = (p) => db.users.find((u) => u.id === p.id);
    eq(db.settings.roleViewPermissions, { admin: [], mod: [] }, 'no view-only permissions by default');
    eq(db.settings.rolePermissions.admin, roles.DEFAULT_ROLE_PERMISSIONS.admin, 'Staff keep their default permissions');
    eq(db.settings.rolePermissions.mod, roles.DEFAULT_ROLE_PERMISSIONS.mod, 'Moderators keep theirs');
    for (const p of [STAFF, MOD]) for (const key of roles.PERMISSION_KEYS) eq(roles.canView(db, U(p), key), roles.can(db, U(p), key), 'default: view = manage for ' + p.username + ' / ' + key);
    ok(roles.PERMISSION_KEYS.every((k) => roles.canView(db, U(OWNER), k) && roles.can(db, U(OWNER), k)), 'the owner sees and manages everything');
    // The Roles page lists every permission a role can have, ticked as stored: saving it unchanged
    // keeps every permission (before, permissions missing from the page, such as the Moderators'
    // Shop settings, were dropped on the first save).
    const page = String(require('../lib/staffhtml').rolesPage(db, U(OWNER)));
    for (const role of ['admin', 'mod']) {
      const shown = [...page.matchAll(new RegExp('name="perm_' + role + '_([a-z_]+)" value="1" (checked)?', 'g'))];
      eq(shown.map((m) => m[1]).sort(), roles.PERMISSION_KEYS.filter((k) => !roles.OWNER_ONLY.has(k)).sort(), 'every permission has a switch for ' + role);
      eq(shown.filter((m) => m[2]).map((m) => m[1]).sort(), roles.rolePermissions(db, role).slice().sort(), 'ticked exactly as stored for ' + role + ' (saving unchanged keeps them all)');
    }
    ok(roles.rolePermissions(db, 'mod').includes('shop') && /name="perm_mod_shop" value="1" checked/.test(page), 'Moderators\' Shop settings are on the page');
    ok(!roles.canView(db, U(PLAYER), 'support') && !roles.canView(db, U(PLAYER), 'match_control'), 'a player sees nothing');
    // Only areas with a read-only page can be view-only; owner-only permissions never.
    db.settings.roleViewPermissions.admin = ['match_control', 'roles', 'security', 'finance_view', 'owner_activity', 'tokens'];
    store.normalizeDb(db);
    eq(db.settings.roleViewPermissions.admin, ['match_control'], 'saved view lists keep only viewable areas');
    ok(roles.canView(db, U(STAFF), 'match_control') && !roles.can(db, U(STAFF), 'match_control'), 'Staff: view Matches, not manage');
    ok(roles.viewOnly(db, U(STAFF), 'match_control') && !roles.viewOnly(db, U(STAFF), 'support'), 'view-only only where granted (support is managed)');
    for (const k of ['roles', 'security', 'owner_activity', 'finance_view', 'tokens']) ok(!roles.canView(db, U(STAFF), k), 'never viewable this way: ' + k);
    // A per-person "never allow" removes viewing too.
    U(STAFF).permissionOverrides = { grant: [], deny: ['match_control'] };
    ok(!roles.canView(db, U(STAFF), 'match_control'), '"Never allow" for a person removes viewing');
    U(STAFF).permissionOverrides = { grant: [], deny: [] };
    // Preview: owner only, a copy, never more.
    const session = { userId: OWNER.id };
    eq(rolePreview.start(db, session, U(STAFF), 'mod').error, 'Only the owner can preview a role.', 'only the owner can preview');
    eq(rolePreview.start(db, session, U(OWNER), 'owner').error, 'Choose Staff or Moderator.', 'only Staff or Moderator');
    ok(rolePreview.start(db, session, U(OWNER), 'mod').ok && rolePreview.active(session, U(OWNER)), 'preview started');
    ok(!rolePreview.active({ ...session }, U(STAFF)), 'a preview mark on anyone else\'s session does nothing');
    const standIn = rolePreview.standIn(U(OWNER), session);
    eq([standIn.id, roles.roleOf(standIn), roles.isOwner(standIn), roles.roleOf(U(OWNER))], [OWNER.id, 'mod', false, 'owner'], 'the stand-in is the owner\'s account as Moderator; the account itself stays owner');
    ok(!roles.can(db, standIn, 'roles') && !roles.can(db, standIn, 'security') && roles.can(db, standIn, 'tokens') === roles.rolePermissions(db, 'mod').includes('tokens'), 'the stand-in has exactly the role\'s permissions');
    ok(!JSON.stringify(standIn).includes('previewRole'), 'the preview mark is never written into the account');
    ok(rolePreview.refused('POST', '/admin/roles/permissions') && rolePreview.refused('POST', '/matches/create') && rolePreview.refused('GET', '/wallet/orders/ord_1234567890abcdef/pay') && rolePreview.refused('GET', '/connections/roblox'), 'a preview refuses changes and pages that call other services');
    ok(!rolePreview.refused('GET', '/admin') && !rolePreview.refused('POST', '/admin/preview/exit') && !rolePreview.refused('POST', '/logout'), 'reading, exiting and signing out stay possible');
    session.previewUntil = new Date(Date.now() - 1000).toISOString();
    ok(!rolePreview.active(session, U(OWNER)), 'a preview ends by itself');
    ok((db.auditLog || []).some((e) => e.action === 'role_preview_started' && e.targetId === 'mod'), 'starting a preview is audited');
  }
  // Gift cards (review finding): staff who may only VIEW gift cards never get a redeemable code.
  // The page is masked on the server: no code in the HTML, a Copy button, a confirm text, the
  // "just created" list or a search by code. Managers (the owner, Moderators by default) keep it.
  {
    const db = store.defaultDb();
    db.users = [structuredClone(OWNER), structuredClone(STAFF), structuredClone(MOD)];
    store.normalizeDb(db);
    db.settings.roleViewPermissions.admin = ['gift_cards'];
    store.normalizeDb(db);
    db.giftCards = [{ id: 'gft_00000000000000a1', code: GIFT_CODE, amountCents: 1000, maxRedemptions: 1, redemptions: [], label: 'Launch prize', createdByUserId: OWNER.id, createdAt: new Date().toISOString() }];
    const U = (p) => db.users.find((u) => u.id === p.id);
    const page = (u, f = {}) => String(require('../lib/v9html').adminGiftCardsPage(db, u, '', f)).replace(/name="q" value="[^"]*"/g, '');
    ok(roles.viewOnly(db, U(STAFF), 'gift_cards'), 'Staff: view gift cards only');
    for (const f of [{}, { status: 'active' }, { q: GIFT_CODE }, { q: 'VIEWTEST' }, { q: 'AB12' }, { created: 'gft_00000000000000a1' }, { status: 'all', created: 'gft_00000000000000a1', q: 'Launch' }]) {
      const html = page(U(STAFF), f);
      ok(!html.includes('VIEWTEST') && !html.includes('AB12'), 'the view-only page never contains the code (' + JSON.stringify(f) + ')');
      ok(!html.includes('data-copy="') && !html.includes('method="post" action="/admin/gift-cards"') && !/\/admin\/gift-cards\/gft_[0-9a-f]+\/(disable|enable)/.test(html), 'no Copy, create, disable or enable for a viewer (' + JSON.stringify(f) + ')');
    }
    ok(page(U(STAFF)).includes('••••CD34'), 'the viewer sees the last 4 characters only');
    ok(!page(U(STAFF), { q: 'VIEWTEST' }).includes('••••CD34'), 'a viewer cannot search by code (no guessing)');
    ok(page(U(STAFF), { q: 'Launch' }).includes('••••CD34'), 'searching by label still works');
    const own = page(U(OWNER), { created: 'gft_00000000000000a1' });
    ok(own.includes(GIFT_CODE) && own.includes('data-copy="' + GIFT_CODE + '"'), 'the owner still sees and copies the full code');
    // Security review (October 2026): managing gift cards shows the full code only of cards you
    // made yourself; the owner's card shows its last 4 characters and cannot be found by its code.
    ok(!page(U(MOD), { q: 'VIEWTEST' }).includes(GIFT_CODE) && page(U(MOD)).includes('••••CD34') && !page(U(MOD), { created: 'gft_00000000000000a1' }).includes(GIFT_CODE), 'a Moderator who manages gift cards does not see the owner\'s code');
    db.giftCards.push({ id: 'gft_00000000000000a2', code: 'MODCARD-EF56-GH78', amountCents: 500, maxRedemptions: 1, redemptions: [], createdByUserId: MOD.id, createdAt: new Date().toISOString() });
    ok(page(U(MOD), { q: 'MODCARD' }).includes('MODCARD-EF56-GH78') && page(U(OWNER)).includes('MODCARD-EF56-GH78'), 'the Moderator sees their own card\'s code, and the owner sees every code');
    db.giftCards.pop();
    // Support is not viewable: tickets are private, so there is no read-only queue to give a role.
    db.settings.roleViewPermissions.admin = ['support', 'gift_cards'];
    store.normalizeDb(db);
    eq(db.settings.roleViewPermissions.admin, ['gift_cards'], 'Support cannot be made view-only');
  }
  console.log('Part A passed (' + checks + ' checks)');

  // ---------------- B. over HTTP ----------------
  const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-roles-'));
  let child = null;
  const serverErrors = [];
  process.on('exit', () => { if (child && !child.killed) child.kill('SIGKILL'); try { fs.unlinkSync(path.join(SANDBOX, 'node_modules')); } catch {} try { fs.rmSync(SANDBOX, { recursive: true, force: true }); } catch {} });
  for (const item of ['server.js', 'package.json', 'lib', 'public']) fs.cpSync(path.join(APP, item), path.join(SANDBOX, item), { recursive: true });
  fs.mkdirSync(path.join(SANDBOX, 'data'), { recursive: true });
  fs.symlinkSync(path.join(APP, 'node_modules'), path.join(SANDBOX, 'node_modules'), 'junction');
  const sstore = require(path.join(SANDBOX, 'lib', 'store.js'));
  const dbFile = path.resolve(sstore.DB_FILE);
  assert.ok(dbFile.startsWith(SANDBOX + path.sep));
  const seed = sstore.defaultDb();
  seed.users.push(structuredClone(OWNER), structuredClone(STAFF), structuredClone(MOD), structuredClone(PLAYER));
  sstore.normalizeDb(seed);
  seed.matches.push({ id: 'mat_0000000000000001', mode: '1v1', status: 'active', creatorId: PLAYER.id, createdAt: new Date().toISOString(), entryCents: 0 });
  seed.giftCards = [{ id: 'gft_00000000000000a1', code: GIFT_CODE, amountCents: 1000, maxRedemptions: 1, redemptions: [], label: 'Launch prize', createdByUserId: OWNER.id, createdAt: new Date().toISOString() }];
  // Unread notifications of the owner's that opening pages would mark as read.
  seed.notifications = seed.notifications || [];
  for (const [n, href] of [[1, '/matches/mat_0000000000000001'], [2, '/admin/disputes/mat_0000000000000001'], [3, '/admin']]) seed.notifications.push({ id: 'ntf_00000000000000' + n, userId: OWNER.id, type: 'admin', title: 'Preview test ' + n, message: '', href, createdAt: new Date().toISOString(), readAt: null });
  // The read-only scope used by a preview: a private copy, no save of any kind.
  fs.writeFileSync(path.resolve(sstore.DB_FILE), JSON.stringify(seed, null, 2));
  {
    const before = fs.readFileSync(path.resolve(sstore.DB_FILE), 'utf8');
    const res = sstore.runReadOnly(() => {
      const a = sstore.loadDb();
      ok(a === sstore.loadDb(), 'one private copy per read-only request');
      a.users.find((u) => u.id === OWNER.id).staffRole = 'admin';
      a.giftCards = [];
      sstore.saveDb(a); sstore.saveSoon(); sstore.markNotificationsRead(a, OWNER.id);
      return sstore.readOnlyState().blockedSaves;
    });
    ok(res >= 2, 'saves inside a preview request are blocked (' + res + ')');
    eq(fs.readFileSync(path.resolve(sstore.DB_FILE), 'utf8'), before, 'the data file is untouched');
    const real = sstore.loadDb();
    ok(real.users.find((u) => u.id === OWNER.id).staffRole === 'owner' && real.giftCards.length === 1 && real.notifications.every((n) => !n.readAt), 'the live data is untouched');
    ok(!sstore.saveSoonPending(), 'no delayed save was scheduled');
  }
  const sauth = require(path.join(SANDBOX, 'lib', 'auth.js'));
  const sessions = Object.fromEntries([['owner', OWNER], ['staff', STAFF], ['mod', MOD], ['player', PLAYER], ['ownerNoCode', OWNER]].map(([k, u]) => [k, sauth.createSession(seed, u.id, { ip: '127.0.0.1', userAgent: 'roles-smoke' })]));
  // Security review (October 2026): changing roles needs a fresh two-step code. The owner has codes
  // on; the 'owner' session entered one, 'ownerNoCode' did not.
  {
    const smfa = require(path.join(SANDBOX, 'lib', 'mfa.js')), o = seed.users.find((u) => u.id === OWNER.id), setup = smfa.beginSetup(o);
    assert.ok(!smfa.confirmSetup(o, smfa.codeAt(setup.secret, smfa.stepAt())).error);
    const ownerSessions = seed.sessions.filter((x) => x.userId === OWNER.id);
    ownerSessions[0].mfaAt = new Date().toISOString();
  }
  fs.writeFileSync(dbFile, JSON.stringify(seed, null, 2));
  const PORT = 8500 + Math.floor(Math.random() * 800);
  child = spawn(process.execPath, ['server.js'], { cwd: SANDBOX, stdio: ['ignore', 'ignore', 'pipe'], env: { PATH: process.env.PATH, NODE_ENV: 'development', PORT: String(PORT), LEDGER_SECRET: process.env.LEDGER_SECRET, PF_QUIET_SECURITY_LOG: '1', PF_TEST_NO_COOLDOWNS: '1' } });
  child.stderr.on('data', (d) => { const t = String(d); if (/Error|TypeError|ReferenceError/.test(t) && !/^\{"security"/.test(t)) serverErrors.push(t.slice(0, 600)); });
  const request = (method, p, { who = null, form = null, headers = {} } = {}) => new Promise((resolve, reject) => {
    const body = form ? new URLSearchParams(form).toString() : null;
    const rq = http.request({ host: '127.0.0.1', port: PORT, method, path: p, headers: { ...(who ? { cookie: 'pf_session=' + sessions[who] } : {}), ...(form ? { 'content-type': 'application/x-www-form-urlencoded', origin: 'http://127.0.0.1:' + PORT, 'content-length': Buffer.byteLength(body) } : {}), ...headers } }, (res) => { let data = ''; res.setEncoding('utf8'); res.on('data', (x) => { data += x; }); res.on('end', () => resolve({ status: res.statusCode, location: res.headers.location || '', body: data })); });
    rq.on('error', reject); if (body) rq.write(body); rq.end();
  });
  const waitFor = async (fn, ms, what) => { const end = Date.now() + ms; while (Date.now() < end) { try { if (await fn()) return; } catch {} await new Promise((r) => setTimeout(r, 150)); } throw new Error('timed out waiting for ' + what); };
  const live = () => JSON.parse(fs.readFileSync(dbFile, 'utf8'));
  const msgOf = (r) => { try { return decodeURIComponent(new URL(r.location, 'http://x').searchParams.get('msg') || ''); } catch { return ''; } };
  // The owner's current matrix as form fields, with changes.
  const matrix = (db, change = {}) => {
    const f = {};
    for (const role of ['admin', 'mod']) {
      for (const k of db.settings.rolePermissions[role]) f['perm_' + role + '_' + k] = '1';
      for (const k of db.settings.roleViewPermissions?.[role] || []) f['view_' + role + '_' + k] = '1';
    }
    return { ...f, ...change };
  };
  try {
    await waitFor(async () => (await request('GET', '/login')).status === 200, 20000, 'server start');
    // B1. Defaults: unchanged access.
    eq((await request('GET', '/admin/matches', { who: 'staff' })).status, 403, 'Staff cannot open Admin → Matches by default');
    eq((await request('GET', '/admin/support', { who: 'staff' })).status, 200, 'Staff open Support (their default)');
    ok(!(await request('GET', '/admin/support', { who: 'staff' })).body.includes('VIEW ONLY'), 'a managed page is not marked view-only');
    eq((await request('GET', '/admin/roles', { who: 'staff' })).status, 403, 'Staff cannot open Roles');
    eq((await request('GET', '/admin/roles', { who: 'mod' })).status, 403, 'Moderators cannot open Roles');
    eq((await request('GET', '/admin/matches', { who: 'player' })).status, 403, 'players cannot open staff pages');
    // B2. Only the owner changes permissions; nobody can grant owner-only ones.
    for (const who of ['staff', 'mod']) {
      const r = await request('POST', '/admin/roles/permissions', { who, form: { perm_admin_roles: '1', perm_admin_tokens: '1', view_admin_match_control: '1', [`perm_${who === 'staff' ? 'admin' : 'mod'}_security`]: '1' } });
      eq(r.status, 403, who + ' cannot save role permissions');
      eq((await request('POST', '/admin/roles/' + (who === 'staff' ? STAFF.id : MOD.id) + '/overrides', { who, form: { ov_tokens: 'grant', ov_roles: 'grant' } })).status, 403, who + ' cannot give themselves permissions');
      eq((await request('POST', '/admin/roles/' + (who === 'staff' ? STAFF.id : MOD.id) + '/role', { who, form: { role: 'mod' } })).status, 403, who + ' cannot change their own role');
    }
    eq(live().settings.rolePermissions, seed.settings.rolePermissions, 'nothing changed');
    const change = { view_admin_match_control: '1', view_admin_disputes: '1', perm_admin_roles: '1', perm_admin_security: '1', perm_admin_owner_activity: '1', view_admin_finance_view: '1', view_mod_roles: '1' };
    ok(/two-step code/.test(msgOf(await request('POST', '/admin/roles/permissions', { who: 'ownerNoCode', form: matrix(live(), { ...change, reason: 'Role test: wider staff access' }) }))), 'without a fresh two-step code the owner\'s change is refused');
    ok(/reason/.test(msgOf(await request('POST', '/admin/roles/permissions', { who: 'owner', form: matrix(live(), change) }))), 'without a reason it is refused');
    eq(live().settings.roleViewPermissions, seed.settings.roleViewPermissions, 'nothing changed by the refused saves');
    const save = await request('POST', '/admin/roles/permissions', { who: 'owner', form: matrix(live(), { ...change, reason: 'Role test: wider staff access' }) });
    ok(/saved/.test(msgOf(save)), 'the owner saves: ' + msgOf(save));
    let db = live();
    eq([db.settings.roleViewPermissions.admin, db.settings.roleViewPermissions.mod], [['disputes', 'match_control'].filter((k) => !db.settings.rolePermissions.admin.includes(k)).sort((a, b) => roles.VIEWABLE.indexOf(a) - roles.VIEWABLE.indexOf(b)), []], 'Staff may now view Matches (and Disputes where not managed); forged view keys are dropped');
    ok(!db.settings.rolePermissions.admin.some((k) => roles.OWNER_ONLY.has(k)), 'owner-only permissions are never saved for a role, whatever the form sends');
    eq(db.settings.rolePermissions.admin, seed.settings.rolePermissions.admin, 'the manage list is exactly what was ticked');
    const entry = (db.auditLog || []).filter((e) => e.action === 'role_permissions_updated').pop();
    ok(entry && entry.actorUserId === OWNER.id && entry.after.view.admin.includes('match_control') && entry.before.view.admin.length === 0 && entry.reason === 'Role test: wider staff access', 'the change is in the audit log with before, after and the reason');
    // B3. View-only: the page opens, marked; every action is refused on the server.
    const page = await request('GET', '/admin/matches', { who: 'staff' });
    ok(page.status === 200 && page.body.includes('data-view-only="1"') && page.body.includes('VIEW ONLY') && /Match control/.test(page.body), 'Staff open Admin → Matches read-only, and the page says so');
    ok((await request('GET', '/admin', { who: 'staff' })).body.includes('href="/admin/matches"'), 'the staff menu now shows Matches');
    const act = await request('POST', '/admin/matches/mat_0000000000000001/decide', { who: 'staff', form: { decision: 'cancel', reason: 'testing a view-only role' } });
    eq(act.status, 403, 'deciding a match is refused (view only)');
    eq(live().matches.find((m) => m.id === 'mat_0000000000000001').status, 'active', 'the match is untouched');
    eq((await request('GET', '/admin/matches', { who: 'mod' })).status, 403, 'Moderators were not given it');
    // B3b. Gift cards, view-only: the code is never sent to the viewer, and nothing can be done.
    const gsave = await request('POST', '/admin/roles/permissions', { who: 'owner', form: matrix(live(), { view_admin_gift_cards: '1', reason: 'Role test: gift card viewers' }) });
    ok(/saved/.test(msgOf(gsave)) && live().settings.roleViewPermissions.admin.includes('gift_cards'), 'Staff may now view gift cards');
    const giftBodies = [];
    for (const q of ['', '?status=active', '?q=' + encodeURIComponent(GIFT_CODE), '?q=VIEWTEST', '?created=gft_00000000000000a1', '?status=all&q=Launch&created=gft_00000000000000a1']) {
      const r = await request('GET', '/admin/gift-cards' + q, { who: 'staff' });
      eq(r.status, 200, 'Staff open Gift cards' + q);
      giftBodies.push(r.body.replace(/name="q" value="[^"]*"/g, ''));
    }
    ok(giftBodies.every((b) => !b.includes('VIEWTEST') && !b.includes('AB12')), 'no response to the viewer contains the code, in any form');
    ok(giftBodies.every((b) => !b.includes('data-copy=') || !/data-copy="[^"]*CD34/.test(b)), 'no Copy button carries it');
    ok(giftBodies[0].includes('data-view-only="1"') && giftBodies[0].includes('••••CD34'), 'the page is marked view-only and shows the last 4 characters');
    eq((await request('POST', '/admin/gift-cards', { who: 'staff', form: { amountTokens: '5', quantity: '1', maxRedemptions: '1' } })).status, 403, 'creating gift cards is refused');
    eq((await request('POST', '/admin/gift-cards/gft_00000000000000a1/disable', { who: 'staff', form: { reason: 'view only' } })).status, 403, 'disabling is refused');
    eq((await request('POST', '/admin/gift-cards/gft_00000000000000a1/enable', { who: 'staff', form: {} })).status, 403, 'enabling is refused');
    // What the viewer saw is not enough to redeem the card.
    for (const guess of ['••••CD34', 'CD34', '****CD34']) await request('POST', '/wallet/redeem', { who: 'staff', form: { code: guess } });
    const card = live().giftCards.find((c) => c.id === 'gft_00000000000000a1');
    ok(card.redemptions.length === 0 && !card.disabledAt, 'the card is untouched and unredeemed');
    ok((await request('GET', '/admin/gift-cards', { who: 'owner' })).body.includes(GIFT_CODE), 'the owner still sees the full code');
    // The owner's own pages are never view-only.
    ok(!(await request('GET', '/admin/matches', { who: 'owner' })).body.includes('VIEW ONLY'), 'the owner always manages');
    // B4. Preview as role.
    eq((await request('POST', '/admin/preview', { who: 'staff', form: { role: 'mod' } })).status, 403, 'Staff cannot preview');
    const bad = await request('POST', '/admin/preview', { who: 'owner', form: { role: 'owner' } });
    ok(/Choose Staff or Moderator/.test(msgOf(bad)), 'only Staff or Moderator can be previewed');
    const start = await request('POST', '/admin/preview', { who: 'owner', form: { role: 'mod' } });
    eq(start.location, '/admin', 'preview started: to the staff overview');
    const asMod = await request('GET', '/admin', { who: 'owner' });
    ok(asMod.status === 200 && asMod.body.includes('class="preview-banner"') && /as a Moderator would/.test(asMod.body), 'every page shows the preview banner');
    ok(!asMod.body.includes('href="/admin/roles"') && !asMod.body.includes('href="/admin/security"') && !asMod.body.includes('href="/admin/finance"'), 'the menu is the Moderator\'s (no Roles, Security or Finance)');
    eq((await request('GET', '/admin/roles', { who: 'owner' })).status, 403, 'owner-only pages are closed in the preview, as for a Moderator');
    eq((await request('GET', '/admin/security', { who: 'owner' })).status, 403, 'Security too');
    eq((await request('GET', '/admin/matches', { who: 'owner' })).status, 403, 'Matches: Moderators have neither view nor manage');
    const write = await request('POST', '/admin/announcements', { who: 'owner', form: { title: 'Hi', body: 'From a preview' } });
    ok(write.status === 403 && /Preview is read-only/.test(write.body), 'nothing can be posted in a preview, even what Moderators may do');
    eq((await request('POST', '/admin/roles/permissions', { who: 'owner', form: matrix(live()) })).status, 403, 'permissions cannot be changed in a preview');
    eq((await request('POST', '/matches/create', { who: 'owner', form: { mode: '1v1' } })).status, 403, 'nor anything as a player');
    eq((await request('GET', '/wallet/orders/ord_1234567890abcdef/pay', { who: 'owner' })).status, 403, 'payment pages do not open in a preview');
    eq((await request('GET', '/api/whatever', { who: 'owner', headers: { accept: 'application/json' } })).status, 404, 'reading is not refused');
    // Pages that normally update something when opened (read marks, match timers) change nothing
    // in a preview: they run on a private copy of the data (lib/store.js runReadOnly).
    for (const p of ['/matches/mat_0000000000000001', '/admin/disputes', '/admin/disputes/mat_0000000000000001', '/notifications', '/admin', '/admin/gift-cards', '/wallet']) await request('GET', p, { who: 'owner' });
    db = live();
    eq([db.users.find((u) => u.id === OWNER.id).staffRole, db.users.find((u) => u.id === OWNER.id).isAdmin], ['owner', true], 'the owner\'s account is still the owner');
    ok(!JSON.stringify(db.users).includes('previewRole'), 'no account holds a preview mark');
    ok((db.auditLog || []).some((e) => e.action === 'role_preview_started' && e.actorUserId === OWNER.id && e.targetId === 'mod'), 'the preview start is audited');
    // Other people are unaffected by the owner's preview.
    eq((await request('GET', '/admin/matches', { who: 'staff' })).status, 200, 'other staff are unaffected');
    const exit = await request('POST', '/admin/preview/exit', { who: 'owner', form: {} });
    ok(/Preview ended/.test(msgOf(exit)), 'exit preview: ' + msgOf(exit));
    ok(live().notifications.filter((n) => n.userId === OWNER.id && /^Preview test/.test(n.title)).every((n) => !n.readAt), 'nothing opened in the preview was marked read (the exit saved the live data)');
    // Outside a preview the same page behaves as always.
    await request('GET', '/matches/mat_0000000000000001', { who: 'owner' });
    await request('POST', '/admin/preview', { who: 'owner', form: { role: 'mod' } });
    ok(live().notifications.find((n) => n.id === 'ntf_000000000000001').readAt, 'without a preview, opening the match marks its notification read as before');
    await request('POST', '/admin/preview/exit', { who: 'owner', form: {} });
    eq((await request('GET', '/admin/roles', { who: 'owner' })).status, 200, 'back to the owner\'s own access');
    ok((live().auditLog || []).some((e) => e.action === 'role_preview_ended'), 'the end is audited');
    // A preview ends by itself.
    await request('POST', '/admin/preview', { who: 'owner', form: { role: 'admin' } });
    ok((await request('GET', '/admin', { who: 'owner' })).body.includes('preview-banner'), 'previewing Staff');
    const previewGift = await request('GET', '/admin/gift-cards?q=' + encodeURIComponent(GIFT_CODE) + '&created=gft_00000000000000a1', { who: 'owner' });
    ok(previewGift.status === 200 && !previewGift.body.replace(/name="q" value="[^"]*"/g, '').includes('VIEWTEST') && previewGift.body.includes('VIEW ONLY'), 'a Staff preview gets the masked, view-only gift cards page');
    child.kill('SIGKILL');
    await new Promise((r) => setTimeout(r, 300));
    const d = live(); const s = d.sessions.find((x) => x.previewRole); ok(s, 'the preview is stored on the session only'); s.previewUntil = new Date(Date.now() - 1000).toISOString(); fs.writeFileSync(dbFile, JSON.stringify(d, null, 2));
    child = spawn(process.execPath, ['server.js'], { cwd: SANDBOX, stdio: ['ignore', 'ignore', 'pipe'], env: { PATH: process.env.PATH, NODE_ENV: 'development', PORT: String(PORT), LEDGER_SECRET: process.env.LEDGER_SECRET, PF_QUIET_SECURITY_LOG: '1', PF_TEST_NO_COOLDOWNS: '1' } });
    await waitFor(async () => (await request('GET', '/login')).status === 200, 20000, 'server restart');
    const after = await request('GET', '/admin/roles', { who: 'owner' });
    ok(after.status === 200 && !after.body.includes('preview-banner'), 'after 30 minutes the owner sees TokenBlox as themselves again');
    ok(after.body.includes('Preview as role') && after.body.includes('name="view_admin_match_control"') && after.body.includes('name="perm_admin_match_control"'), 'the Roles page has View and Manage switches and the preview');
    eq(serverErrors, [], 'no server errors');
  } finally {
    if (child) child.kill('SIGKILL');
  }
  console.log('TokenBlox role permission checks passed (' + checks + ' checks: defaults unchanged, view-only pages, refused actions, escalation attempts, owner-only changes, audit, preview)');
})().catch((err) => { console.error(err); process.exit(1); });
