// Appeals (lib/appeals.js): a player's match appeal, Admin → Appeals (match appeals; ban appeals
// are lib/banAppeals.js at /admin/ban-appeals), the old /ban-appeal address (now /appeal) and the
// owner's final settlement for a blocked account (lib/cash.js ownerFinalSettlement).
const appeals = require('./appeals');
const roles = require('./roles');
const views = require('./appealshtml');

async function handle(ctx) {
  const { req, res, url, pathname, db, saveDb, send, redirect, parseBody, requireUser, requireAdmin, requirePermission } = ctx;

  const matchAppeal = pathname.match(/^\/matches\/(mat_[a-f0-9]+)\/appeal$/);
  if (matchAppeal && req.method === 'POST') {
    const auth = requireUser(req, res, db); if (!auth) return true;
    const back = (msg) => (redirect(res, '/matches/' + matchAppeal[1] + '?msg=' + encodeURIComponent(msg) + '#appeal'), true);
    const m = (db.matches || []).find((x) => x.id === matchAppeal[1]);
    if (!m) return back('Match not found.');
    const body = await parseBody(req);
    const r = appeals.fileMatchAppeal(db, auth.user, m, body.reason);
    if (r.error) return back(r.error);
    saveDb(db); return back('Appeal sent. A different staff member will review it.');
  }

  // The old ban appeal address (one-time link at sign-in) leads to the one ban appeal page.
  if (pathname === '/ban-appeal' && req.method === 'GET') return redirect(res, '/appeal'), true;

  // Owner: pays a blocked, suspended or restricted player's Real Money (or one whose country does not
  // allow withdrawals) to their saved payout address (fresh two-step code, legal confirmation).
  const settle = pathname.match(/^\/admin\/users\/(usr_[a-f0-9]+)\/final-settlement$/);
  if (settle && req.method === 'POST') {
    const auth = requireAdmin(req, res, db); if (!auth) return true;
    const body = await parseBody(req);
    const back = (msg) => (redirect(res, require('./moderation').withMsg(require('./moderation').adminReturn(body), msg)), true);
    if (!roles.isOwner(auth.user)) return back('Only the owner can make a final settlement.');
    const codeProblem = require('./v9').freshCodeProblem(db, auth); if (codeProblem) return back(codeProblem);
    const target = (db.users || []).find((u) => u.id === settle[1]);
    const r = require('./cash').ownerFinalSettlement(db, auth.user, target, Math.round(Number(body.amount) * 100), body.reason, { legalConfirm: body.legalConfirm === '1' });
    if (r.error) return back(r.error);
    saveDb(db); return back(r.withdrawal.status === 'approved' ? 'Final settlement created for @' + target.username + ': it waits in Admin → Finance → payouts like any approved withdrawal.' : 'Final settlement created for @' + target.username + '. The account has risk signals: check them, then approve it in Admin → Finance → Withdrawals.');
  }

  if (!pathname.startsWith('/admin/appeals')) return false;
  if (req.method === 'GET' && pathname === '/admin/appeals') {
    const auth = requireAdmin(req, res, db); if (!auth) return true;
    // Staff who handle bans but not match decisions go straight to the Ban appeals tab.
    if (!roles.canView(db, auth.user, 'disputes') && roles.can(db, auth.user, 'suspend_ban')) return redirect(res, '/admin/ban-appeals'), true;
    if (!roles.canView(db, auth.user, 'disputes') && !roles.canView(db, auth.user, 'suspend_ban')) return send(res, 403, require('./html').errorPage({ status: 403, user: auth.user, title: 'Not part of your role', message: 'Appeals need the Match decisions or the Suspend and ban permission.' })), true;
    return send(res, 200, views.adminAppealsPage(db, auth.user, auth.session, url.searchParams.get('msg') || '')), true;
  }
  if (req.method !== 'POST') return false;
  const back = (msg, anchor = '') => (redirect(res, '/admin/appeals?msg=' + encodeURIComponent(msg) + (anchor ? '#' + anchor : '')), true);
  const matchAct = pathname.match(/^\/admin\/appeals\/match\/(mat_[a-f0-9]+)\/(apl_[a-f0-9]+)\/(decide|apply|close)$/);
  if (matchAct) {
    const auth = requirePermission(req, res, db, 'disputes'); if (!auth) return true;
    const m = (db.matches || []).find((x) => x.id === matchAct[1]);
    if (!m) return back('Match not found.');
    const body = await parseBody(req);
    if (matchAct[3] !== 'decide') { const codeProblem = require('./v9').freshCodeProblem(db, auth); if (codeProblem) return back(codeProblem, matchAct[2]); }
    const r = matchAct[3] === 'decide' ? appeals.decideMatchAppeal(db, auth.user, m, matchAct[2], { verdict: body.verdict, newOutcome: body.newOutcome, note: body.note })
      : matchAct[3] === 'apply' ? appeals.applyMatchAppeal(db, auth.user, m, matchAct[2])
      : appeals.closeMatchAppeal(db, auth.user, m, matchAct[2], body.note);
    if (r.error) return back(r.error, matchAct[2]);
    saveDb(db); return back(matchAct[3] === 'decide' ? 'Outcome saved. The players were told.' : matchAct[3] === 'apply' ? 'The new result was applied.' : 'Appeal closed. The match\'s winnings are no longer held for it.', matchAct[2]);
  }
  return false;
}

module.exports = { handle };
