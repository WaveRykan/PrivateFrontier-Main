// Kinguin routes (lib/kinguin.js, pages in lib/kinguinhtml.js).
//
//   POST /api/kinguin/webhook                 Kinguin's product.update, order.status and order.complete
//                                             webhooks (X-Event-Secret must match KINGUIN_WEBHOOK_SECRET;
//                                             answered 204, recorded only, read again by the job;
//                                             other events with the right secret: 204, logged)
//   GET  /gift-cards/mine/:id/key             an image key, only to its buyer after the reveal
// Owner only (inside Admin → Gift card store):
//   GET  /admin/gift-store/kinguin            ?q= search Kinguin's catalog, ?add=<productId>, ?edit=<card id>,
//                                             ?check=1 connection check (GET requests to Kinguin only)
//   POST /admin/gift-store/kinguin/settings
//   POST /admin/gift-store/kinguin/products/:productId     add a product as a gift card
//   POST /admin/gift-store/kinguin/cards/:id                 edit a Kinguin gift card
//   POST /admin/gift-store/kinguin/orders/:id/(check|release|deliver|return)
//   POST /admin/gift-store/kinguin/cards/:id/simulate      owner's simulated test purchase
//   POST /admin/gift-store/kinguin/topup                   record a Kinguin balance top-up (two-step code)
// Real orders are switched only on Railway: KINGUIN_ENV=production and KINGUIN_LIVE_ORDERS=true.
const kinguin = require('./kinguin');
const views = require('./kinguinhtml');
const security = require('./security');
const mfa = require('./mfa');

const PRODUCT = '[A-Za-z0-9]{6,40}';
const BALANCE_MAX_AGE_MS = 2 * 60000;

async function handle(ctx) {
  const { req, res, url, pathname, db, saveDb, send, redirect, parseBody, readRawBody, requireUser, requirePermission, loadDb } = ctx;

  if (req.method === 'POST' && pathname === '/api/kinguin/webhook') {
    let raw = '';
    try { raw = await readRawBody(req); } catch { res.writeHead(400); res.end(); return true; }
    if (raw.length > 64 * 1024) { res.writeHead(413); res.end(); return true; }
    const r = kinguin.webhook(db, req.headers, raw);
    if (r.status === 401) security.logEvent(db, { type: 'kinguin_webhook_refused', severity: 'medium', detail: 'A Kinguin webhook arrived without the right secret.' });
    if (r.status === 204 && !r.duplicate) saveDb(db); else if (r.status === 401) saveDb(db);
    res.writeHead(r.status); res.end(); return true;
  }

  const key = pathname.match(/^\/gift-cards\/mine\/(gcp_[a-f0-9]{16})\/key$/);
  if (key && req.method === 'GET') {
    const auth = requireUser(req, res, db); if (!auth) return true;
    const gs = require('./giftshop');
    const d = gs.state(db).deliveries.find((x) => x.id === key[1] && x.userId === auth.user.id);
    const sale = d && require('./economy').sales(db).find((o) => o.id === d.orderId);
    const data = d && d.keyKind === 'image' && d.revealedAt && sale?.status !== 'refunded' ? kinguin.readImageKey(d) : null;
    if (!data) { res.writeHead(404, { 'Cache-Control': 'no-store' }); res.end(); return true; }
    res.writeHead(200, { 'Content-Type': d.keyMime, 'Content-Length': data.length, 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'none'; sandbox", 'Content-Disposition': 'inline' });
    res.end(data); return true;
  }

  if (!pathname.startsWith('/admin/gift-store/kinguin')) return false;
  const auth = requirePermission(req, res, db, 'gift_store'); if (!auth) return true;
  if (!require('./roles').isOwner(auth.user)) return send(res, 403, require('./html').layout({ title: 'Owner only', user: auth.user, body: '<main class="app-shell"><section class="panel empty-state"><b>Owner only</b><span>Only the owner can manage Kinguin gift cards.</span><a class="button secondary" href="/admin/gift-store">Back to the gift card store</a></section></main>' })), true;
  const base = '/admin/gift-store/kinguin';
  const go = (to, msg, ok = false) => (redirect(res, to + (to.includes('?') ? '&' : '?') + 'msg=' + encodeURIComponent(msg) + (ok ? '&ok=1' : '')), true);

  if (req.method === 'GET' && pathname === base) {
    // GET requests may call Kinguin (POSTs never do): the catalog search and the balance.
    const q = String(url.searchParams.get('q') || '').trim().slice(0, 60);
    const giftOnly = url.searchParams.get('all') !== '1';
    let search = null, balance = kinguin.state(db).balance || null, check = null;
    if (kinguin.configured()) {
      if (q.length >= 3) {
        let r = null; try { r = await kinguin.call('GET', '/v1/products', { query: { name: q, limit: 25, ...(giftOnly ? { tags: 'prepaid' } : {}) } }); } catch {}
        const list = r && r.status === 200 && Array.isArray(r.json?.results) ? r.json.results.map(kinguin.normalizeProduct).filter(Boolean) : null;
        search = list ? { ok: true, list, total: Number(r.json.item_count) || list.length } : { error: r ? kinguin.errorText(r) : 'Kinguin could not be reached.' };
      }
      if (url.searchParams.get('check') === '1') {
        check = await kinguin.connectionCheck(db);
        if (check.balanceEurCents !== undefined) balance = { eurCents: check.balanceEurCents, at: check.at };
      }
      if (!balance || Date.now() - Date.parse(balance.at) > BALANCE_MAX_AGE_MS) {
        let r = null; try { r = await kinguin.call('GET', '/v1/balance', { timeoutMs: 8000 }); } catch {}
        balance = r && r.status === 200 && Number.isFinite(Number(r.json?.balance)) ? { eurCents: Math.floor(Number(r.json.balance) * 100 + 1e-6), at: new Date().toISOString() } : { error: r ? kinguin.errorText(r) : 'Kinguin could not be reached.', at: new Date().toISOString() };
      }
      await security.serialize(async () => {
        const live = loadDb(), s = kinguin.state(live);
        s.balance = balance;
        // Search results are kept for an hour so "Add" can use them without calling Kinguin again.
        const cutoff = Date.now() - 3600000;
        for (const [id, v] of Object.entries(s.searchCache)) if (Date.parse(v.at) < cutoff) delete s.searchCache[id];
        if (search?.ok) for (const p of search.list) s.searchCache[p.productId] = { product: p, at: new Date().toISOString() };
        saveDb(live);
      });
    }
    const mfaFresh = mfa.enabled(auth.user) && mfa.fresh(auth.session, require('./financeAdmin').settings(db).mfaWindowMinutes);
    return send(res, 200, views.adminPage(loadDb(), auth.user, { q, giftOnly, search, check, mfaFresh, add: url.searchParams.get('add') || '', edit: url.searchParams.get('edit') || '', message: url.searchParams.get('msg') || '', ok: url.searchParams.get('ok') === '1' })), true;
  }
  if (req.method !== 'POST') return false;
  const body = await parseBody(req);
  if (pathname === base + '/settings') {
    const r = kinguin.setSettings(db, auth.user, body);
    if (r.error) return go(base, r.error);
    saveDb(db); return go(base, 'Kinguin settings saved.', true);
  }
  const addP = pathname.match(new RegExp('^' + base + '/products/(' + PRODUCT + ')$'));
  if (addP) {
    const r = kinguin.addCard(db, auth.user, addP[1], body);
    if (r.error) return go(base + '?add=' + encodeURIComponent(addP[1]) + '#add', r.error);
    saveDb(db); return go(base + '#cards', r.card.name + ' is in the store.', true);
  }
  const editC = pathname.match(new RegExp('^' + base + '/cards/(gcd_[a-f0-9]{16})$'));
  if (editC) {
    const r = kinguin.updateCard(db, auth.user, editC[1], body);
    if (r.error) return go(base + '?edit=' + editC[1] + '#edit', r.error);
    saveDb(db); return go(base + '#cards', 'Saved.', true);
  }
  if (pathname === base + '/topup') {
    if (!mfa.enabled(auth.user)) return go(base + '#live', 'Turn on two-step codes first (Admin → Finance).');
    let fresh = mfa.fresh(auth.session, require('./financeAdmin').settings(db).mfaWindowMinutes);
    if (!fresh) {
      const v = mfa.verify(auth.user, auth.session, String(body.code || '').trim());
      saveDb(db); // a wrong code is counted
      if (v.error) return go(base + '#live', v.error);
      fresh = true;
    }
    const r = kinguin.recordTopUp(db, auth.user, body, { mfaFresh: fresh });
    if (r.error) return go(base + '#live', r.error);
    saveDb(db); return go(base + '#live', r.message, true);
  }
  const sim = pathname.match(new RegExp('^' + base + '/cards/(gcd_[a-f0-9]{16})/simulate$'));
  if (sim) {
    const r = kinguin.simulatePurchase(db, auth.user, sim[1]);
    if (r.error) return go(base + '#cards', r.error);
    saveDb(db); return go(base + '#orders', r.message, true);
  }
  const act = pathname.match(new RegExp('^' + base + '/orders/(kgo_[a-f0-9]{16})/(check|release|deliver|return)$'));
  if (act) {
    // Giving Tokens back or delivering a stored key moves value: a fresh two-step code first (security review, October 2026).
    if (act[2] !== 'check') { const codeProblem = require('./v9').freshCodeProblem(db, auth); if (codeProblem) return go(base + '#orders', codeProblem); }
    const r = kinguin.orderAction(db, auth.user, act[1], act[2], body.reason, Date.now(), { dashboardChecked: body.dashboardChecked === '1', absorbCost: body.absorbCost === '1' });
    if (r.error) return go(base + '#orders', r.error);
    saveDb(db); return go(base + '#orders', r.message, true);
  }
  return false;
}

module.exports = { handle };
