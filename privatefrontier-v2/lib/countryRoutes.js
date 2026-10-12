// Admin → Countries (owner; viewing needs finance_view), the player's country of residence,
// and the money terms pages (phase F7).
const countries = require('./countries');
const terms = require('./terms');
const roles = require('./roles');
const mfa = require('./mfa');
const html = require('./countryhtml');

async function handle(ctx) {
  const { req, res, url, pathname, db, saveDb, send, redirect, parseBody, requireUser, requirePermission } = ctx;

  const termsView = pathname.match(/^\/terms\/money\/(payments|cash|withdrawals)$/);
  if (termsView && req.method === 'GET') {
    const auth = ctx.currentUser(req, db);
    return send(res, 200, html.termsPage(db, auth.user, termsView[1], url.searchParams.get('msg') || '')), true;
  }
  const termsAccept = pathname.match(/^\/terms\/money\/(payments|cash|withdrawals)\/accept$/);
  if (termsAccept && req.method === 'POST') {
    const auth = requireUser(req, res, db); if (!auth) return true;
    const body = await parseBody(req);
    if (body.agree !== '1') return redirect(res, '/terms/money/' + termsAccept[1] + '?msg=' + encodeURIComponent('Tick the box to accept.')), true;
    terms.accept(db, auth.user, termsAccept[1], req);
    saveDb(db);
    return redirect(res, '/wallet?msg=' + encodeURIComponent('Terms accepted (' + terms.DOCS[termsAccept[1]].title + ').')), true;
  }

  if (pathname === '/settings/residency' && req.method === 'POST') {
    const auth = requireUser(req, res, db); if (!auth) return true;
    const body = await parseBody(req);
    const r = countries.setResidence(db, auth.user, body.country);
    if (!r.error) saveDb(db);
    // The gift card store asks for the country when it cannot be confirmed, and returns there.
    if (body.back === 'gift-cards') return redirect(res, '/gift-cards?msg=' + encodeURIComponent(r.error || 'Country saved. It stays unverified until where you connect from confirms it.') + (r.error ? '' : '&ok=1')), true;
    return redirect(res, '/settings?msg=' + encodeURIComponent(r.error || 'Country of residence saved.') + '#identity'), true;
  }

  if (!pathname.startsWith('/admin/countries')) return false;
  const auth = requirePermission(req, res, db, 'finance_view'); if (!auth) return true;
  if (req.method === 'GET' && pathname === '/admin/countries') return send(res, 200, html.countriesPage(db, auth.user, auth.session, url.searchParams.get('q') || '', url.searchParams.get('msg') || '')), true;
  if (req.method !== 'POST') return false;
  const body = await parseBody(req);
  const back = (msg) => (redirect(res, '/admin/countries?msg=' + encodeURIComponent(msg) + (body.q ? '&q=' + encodeURIComponent(body.q) : '')), true);
  if (!roles.isOwner(auth.user)) return back('Only the owner can change country rules.');
  if (!mfa.enabled(auth.user)) return back('Set up two-step codes first (Admin → Finance).');
  if (!mfa.fresh(auth.session, require('./financeAdmin').settings(db).mfaWindowMinutes)) return back('Enter your two-step code first (Admin → Finance).');
  if (pathname === '/admin/countries/rules') {
    // "Apply to all shown" sends the search; the list is rebuilt exactly as the page showed it.
    const codes = body.scope === 'shown' ? html.shownCountries(body.q).map((c) => c.code) : [].concat(body.code || []);
    const r = countries.setRules(db, auth.user, codes, String(body.feature || ''), body.allow === '1');
    if (!r.error) saveDb(db);
    return back(r.error || 'Saved for ' + r.count + ' countr' + (r.count === 1 ? 'y' : 'ies') + '.');
  }
  if (pathname === '/admin/countries/unknown') {
    countries.setUnknownSite(db, auth.user, body.allow === '1'); saveDb(db);
    return back('Saved.');
  }
  return false;
}
module.exports = { handle };
