// Routes for Admin → Finance (phase F3). Reading needs finance_view; every change needs the
// owner with a two-step code confirmed within the last few minutes.
const fa = require('./financeAdmin');
const mfa = require('./mfa');
const roles = require('./roles');
const views = require('./financehtml');

async function handle(ctx) {
  const { req, res, url, pathname, db, saveDb, send, redirect, parseBody, requirePermission } = ctx;
  if (!pathname.startsWith('/admin/finance')) return false;
  const back = (msg, hash = '') => (redirect(res, '/admin/finance?msg=' + encodeURIComponent(msg) + hash), true);

  if (req.method === 'GET' && pathname === '/admin/finance') {
    const auth = requirePermission(req, res, db, 'finance_view'); if (!auth) return true;
    return send(res, 200, views.financePage(db, auth.user, auth.session, url.searchParams.get('msg') || '')), true;
  }
  if (req.method !== 'POST') return false;
  const auth = requirePermission(req, res, db, 'finance_view'); if (!auth) return true;
  const body = await parseBody(req);
  const owner = roles.isOwner(auth.user);

  // ---- two-step codes ----
  if (pathname === '/admin/finance/mfa/start') {
    if (mfa.enabled(auth.user)) return back('Two-step codes are already on.');
    let setup;
    try { setup = mfa.beginSetup(auth.user); } catch (e) { return back(e.message); }
    saveDb(db);
    return send(res, 200, views.mfaSetupPage(auth.user, setup)), true;
  }
  if (pathname === '/admin/finance/mfa/confirm') {
    const r = mfa.confirmSetup(auth.user, body.code);
    if (r.error) {
      saveDb(db);
      const secret = mfa.pendingSecret(auth.user);
      if (!secret) return back(r.error, '#mfa');
      return send(res, 400, views.mfaSetupPage(auth.user, { secret, uri: 'otpauth://totp/TokenBlox?secret=' + secret + '&issuer=TokenBlox&digits=6&period=30' }, r.error)), true;
    }
    if (auth.session) auth.session.mfaAt = new Date().toISOString();
    ctx.audit(db, { actorUserId: auth.user.id, action: 'mfa_enabled', targetType: 'user', targetId: auth.user.id });
    ctx.logEvent(db, { type: 'mfa_enabled', severity: 'medium', userId: auth.user.id, detail: '@' + auth.user.username + ' turned on two-step codes.' });
    saveDb(db);
    return send(res, 200, views.mfaRecoveryPage(auth.user, r.recovery)), true;
  }
  if (pathname === '/admin/finance/mfa/verify') {
    const r = mfa.verify(auth.user, auth.session, body.code);
    if (r.error) ctx.logEvent(db, { type: 'mfa_failed', severity: 'medium', userId: auth.user.id, detail: '@' + auth.user.username + ' typed a wrong two-step code.' });
    saveDb(db);
    return back(r.error || (r.how === 'recovery' ? 'Recovery code used (' + r.recoveryLeft + ' left). Set up a new phone soon.' : 'Code confirmed.'), '#mfa');
  }

  // Everything below changes money: a fresh code is required (owner and finance reviewers).
  const s = fa.settings(db);
  if (!mfa.enabled(auth.user)) return back('Set up two-step codes first.', '#mfa');
  if (!mfa.fresh(auth.session, s.mfaWindowMinutes)) return back('Enter your two-step code first.', '#mfa');

  // Withdrawal review (finance_withdrawal_review) and review holds (finance_risk).
  const wReview = pathname.match(/^\/admin\/finance\/withdrawals\/(wdr_[a-f0-9]{16})\/(approve|reject|hold)$/);
  if (wReview) {
    if (!owner && !roles.can(db, auth.user, 'finance_withdrawal_review')) return back('You cannot review withdrawals.', '#withdrawals');
    const r = require('./cash').review(db, auth.user, wReview[1], wReview[2], body.reason);
    if (!r.error) saveDb(db);
    return back(r.error || 'Withdrawal ' + r.withdrawal.status.replace(/_/g, ' ') + '.', '#withdrawals');
  }
  const pDecide = pathname.match(/^\/admin\/finance\/pending\/(pact_[a-f0-9]+)\/(approve|reject)$/);
  if (pDecide) {
    const r = fa.decidePending(db, auth.user, pDecide[1], pDecide[2] === 'approve', body.reason);
    if (!r.error) saveDb(db);
    return back(r.error || (pDecide[2] === 'approve' ? 'Approved. It runs when its waiting time ends.' : 'Rejected; it will not run.'), '#pending');
  }
  const hReview = pathname.match(/^\/admin\/finance\/holds\/(chold_[a-f0-9]{16})\/clear$/);
  if (hReview) {
    if (!owner && !roles.can(db, auth.user, 'finance_risk')) return back('You cannot clear review holds.', '#withdrawals');
    const r = require('./cash').clearReview(db, auth.user, hReview[1], body.reason);
    if (!r.error) saveDb(db);
    return back(r.error || 'Review cleared; the winnings release on schedule.', '#withdrawals');
  }
  if (!owner) return back('Only the owner can change finance.');

  if (pathname === '/admin/finance/settings') {
    const r = fa.saveSettings(db, auth.user, body);
    if (!r.error) saveDb(db);
    return back(r.error || 'Financial settings saved.', '#settings');
  }
  if (pathname === '/admin/finance/switch') {
    const r = fa.saveSettings(db, auth.user, { realMoneyEnabled: body.realMoneyEnabled === '1' ? '1' : '0' });
    if (!r.error) saveDb(db);
    return back(r.error || (body.realMoneyEnabled === '1' ? 'Real money switched on.' : 'Real money switched off.'), '#launch');
  }
  if (pathname === '/admin/finance/legal') {
    const r = fa.recordLegalApproval(db, auth.user, body.note);
    if (!r.error) saveDb(db);
    return back(r.error || 'Legal approval recorded.', '#launch');
  }
  if (pathname === '/admin/finance/pause') {
    const r = fa.setEmergencyPause(db, auth.user, body.paused === '1', body.reason);
    if (!r.error) saveDb(db);
    return back(r.error || (body.paused === '1' ? 'Real-money activity paused.' : 'Real-money activity resumed.'), '#pause');
  }
  if (pathname === '/admin/finance/grants') {
    const name = String(body.username || '').trim().replace(/^@/, '').toLowerCase();
    const recipient = (db.users || []).find((u) => String(u.username || '').toLowerCase() === name);
    if (!recipient) return back('No player is called @' + name + '.', '#grants');
    const r = fa.grant(db, auth.user, { ...body, recipientId: recipient.id });
    if (!r.error) saveDb(db);
    return back(r.error || r.message, '#grants');
  }
  if (pathname === '/admin/finance/budgets') {
    const staff = (db.users || []).find((u) => u.id === String(body.staffId || '') && roles.isStaff(u) && !roles.isOwner(u));
    if (!staff) return back('Staff member not found.', '#budgets');
    const r = fa.setStaffBudget(db, auth.user, staff, body.daily, body.monthly);
    if (!r.error) saveDb(db);
    return back(r.error || 'Budget saved for @' + staff.username + '.', '#budgets');
  }
  if (pathname === '/admin/finance/packages') {
    // Up to 6 rows: price ($), Tokens, bonus Tokens; empty rows are dropped.
    const rows = [];
    for (let i = 0; i < 6; i++) {
      if (!String(body['price' + i] || '').trim()) continue;
      rows.push({ id: body['id' + i], price: body['price' + i], tokens: body['tokens' + i], bonus: body['bonus' + i] || 0, active: body['active' + i] === '1' });
    }
    const r = require('./payments').setPackages(db, auth.user, rows);
    if (!r.error) saveDb(db);
    return back(r.error || 'Packages saved.', '#packages');
  }
  const extra = pathname.match(/^\/admin\/finance\/giftcards\/(gft_[a-f0-9]+)\/extra$/);
  if (extra) {
    const card = (db.giftCards || []).find((c) => c.id === extra[1]);
    const r = require('./giftcards').addExtraValue(db, auth.user, card, body.totalTokens, { acknowledged: body.acknowledge === '1', reason: body.reason, mfaFresh: true });
    if (!r.error) saveDb(db);
    return back(r.error || 'Extra promotional value added to the card.', '#orders');
  }
  if (pathname === '/admin/finance/approvers') {
    const names = String(body.usernames || '').split(/[\s,]+/).map((x) => x.replace(/^@/, '').toLowerCase()).filter(Boolean);
    const ids = [];
    for (const n of names) { const u = (db.users || []).find((x) => String(x.username || '').toLowerCase() === n); if (!u) return back('No staff member is called @' + n + '.', '#pending'); ids.push(u.id); }
    const r = fa.setSecondApprovers(db, auth.user, ids);
    if (!r.error) saveDb(db);
    return back(r.error || (ids.length ? 'Independent approvers saved.' : 'Independent approval switched off.'), '#pending');
  }
  const cancel = pathname.match(/^\/admin\/finance\/pending\/(pact_[a-f0-9]+)\/cancel$/);
  if (cancel) {
    const r = fa.cancelPending(db, auth.user, cancel[1], body.reason);
    if (!r.error) saveDb(db);
    return back(r.error || 'Waiting grant cancelled.', '#pending');
  }
  return false;
}

module.exports = { handle };
