// Admin → Analytics routes (phase F6). Reading needs finance_view; CSV exports (which contain
// personal data) are owner only.
const A = require('./analytics');
const views = require('./analyticshtml');
const roles = require('./roles');

async function handle(ctx) {
  const { req, res, url, pathname, db, send, requirePermission, audit, saveDb } = ctx;
  if (!pathname.startsWith('/admin/analytics') || req.method !== 'GET') return false;
  const auth = requirePermission(req, res, db, 'finance_view'); if (!auth) return true;
  const params = Object.fromEntries(url.searchParams.entries());
  const r = A.range(params);
  if (pathname === '/admin/analytics') return send(res, 200, views.overviewPage(db, auth.user, r)), true;
  if (pathname === '/admin/analytics/players') return send(res, 200, views.playersPage(db, auth.user, params.q || '', params.page)), true;
  if (pathname === '/admin/analytics/issued') return send(res, 200, views.issuedPage(db, auth.user, r)), true;
  if (pathname === '/admin/analytics/giftcards') return send(res, 200, views.giftcardsPage(db, auth.user, r)), true;
  const one = pathname.match(/^\/admin\/analytics\/players\/(usr_[a-f0-9]+)$/);
  if (one) {
    const u = (db.users || []).find((x) => x.id === one[1]);
    if (!u) return send(res, 404, ctx.views.errorPage({ status: 404, user: auth.user })), true;
    return send(res, 200, views.playerPage(db, auth.user, u, { session: auth.session, message: params.msg || '' })), true;
  }
  if (pathname === '/admin/analytics/audit') return send(res, 200, views.auditPage(db, auth.user, r, { actor: params.actor, action: params.action })), true;
  if (pathname === '/admin/analytics/export.csv') {
    if (!roles.isOwner(auth.user)) return send(res, 403, ctx.views.errorPage({ status: 403, user: auth.user, title: 'Owner only', message: 'Exports contain personal data, so only the owner can download them.' })), true;
    const rows = A.exportRows(db, String(params.type || ''), r);
    if (!rows) return send(res, 400, 'Unknown export.'), true;
    audit(db, { actorUserId: auth.user.id, action: 'finance_export', targetType: 'export', targetId: String(params.type), after: { from: r.fromIso, to: r.toIso, rows: rows.length - 1 } });
    saveDb(db);
    res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="tokenblox-' + params.type + '-' + r.fromIso.slice(0, 10) + '-' + r.toIso.slice(0, 10) + '.csv"', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end('﻿' + A.csv(rows));
    return true;
  }
  return false;
}
module.exports = { handle };
