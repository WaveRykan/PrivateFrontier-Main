// Player payment routes and the provider webhook (phase F4).
//   POST /api/payments/webhook/:provider   signed provider events (no session, no browser)
//   GET  /wallet/buy                       opens the Wallet pop-up (the old page is gone)
//   POST /wallet/buy                       creates an order and sends the player to the provider
//   GET  /wallet/orders/:id                the player's own order (and a bought gift card code)
//   GET  /wallet/orders/:id/pay            PayDo: creates the invoice and opens PayDo's checkout
//   POST /api/payments/ipn/paydo           PayDo notifications (recorded, then confirmed by API)
//   POST /api/payments/webhook/xsolla      Xsolla signed webhooks (lib/xsolla.js)
//   GET  /wallet/orders/:id/pay            also opens Xsolla Pay Station (server-side token)
//   GET  /wallet/adjustments/:id           the player's own balance correction and its appeal
// Purchases stay closed while real money is off (Admin → Finance launch conditions).
const payments = require('./payments');
const fa = require('./financeAdmin');
const views = require('./paymenthtml');

const invoiceInFlight = new Set();

async function handle(ctx) {
  const { req, res, url, pathname, db, saveDb, send, redirect, parseBody, readRawBody, requireUser } = ctx;

  const hook = pathname.match(/^\/api\/payments\/webhook\/([a-z0-9_-]{2,30})$/);
  // Xsolla answers in its own format: 204 when handled, 400 + {"error":{"code":...}} otherwise.
  if (hook && req.method === 'POST' && hook[1] === 'xsolla') {
    const raw = await readRawBody(req);
    const r = require('./xsolla').handleWebhook(db, raw, req.headers, require('./security').clientIp(req));
    saveDb(db);
    if (r.status === 204) { res.writeHead(204, { 'Cache-Control': 'no-store' }); res.end(); return true; }
    res.writeHead(r.status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(r.body || {}));
    return true;
  }
  if (hook && req.method === 'POST') {
    const raw = await readRawBody(req);
    const r = payments.receiveWebhook(db, hook[1], raw, req.headers);
    saveDb(db);
    res.writeHead(r.status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ ok: r.status === 200, message: r.message }));
    return true;
  }

  if (pathname === '/wallet/buy') {
    const auth = requireUser(req, res, db); if (!auth) return true;
    const open = fa.tokenSalesActive(db);
    // Buying happens in the Wallet pop-up only: the old full page is gone, and its address (old
    // links, the Shop's Tokens tab, PayDo's product link) opens the pop-up on the Wallet page.
    const popup = (msg, pkg) => '/wallet?buy=1' + (pkg ? '&package=' + encodeURIComponent(pkg) : '') + (msg ? '&msg=' + encodeURIComponent(msg) : '');
    if (req.method === 'GET') return redirect(res, popup('', /^pkg_[A-Za-z0-9_]{1,40}$/.test(url.searchParams.get('package') || '') ? url.searchParams.get('package') : '')), true;
    if (req.method !== 'POST') return false;
    const body = await parseBody(req);
    if (!open) return redirect(res, popup('Buying Tokens is not available yet. Nothing was charged.')), true;
    const blocked = countryBlock(db, req, auth.user, body.kind === 'giftcard' ? 'giftcard_purchase' : 'token_purchase');
    if (blocked) return redirect(res, popup(blocked)), true;
    if (body.acceptTerms !== '1') return redirect(res, popup('Accept the payment and wallet terms to continue.')), true;
    const version = require('./terms').accept(db, auth.user, 'payments', req);
    const r = payments.createOrder(db, auth.user, { packageId: String(body.packageId || ''), kind: body.kind === 'giftcard' ? 'giftcard' : 'tokens', providerName: String(body.provider || ''), termsVersion: version });
    if (r.error) return redirect(res, popup(r.error)), true;
    saveDb(db);
    return redirect(res, r.url), true;
  }

  if (req.method === 'POST' && pathname === '/wallet/withdraw') {
    const auth = requireUser(req, res, db); if (!auth) return true;
    const body = await parseBody(req);
    const cents = Math.round(Number(body.amount) * 100);
    if (body.acceptWithdrawTerms === '1') require('./terms').accept(db, auth.user, 'withdrawals', req);
    // The player confirmed the payout their page showed; if the server's figure differs (the fee
    // settings changed meanwhile), nothing is withdrawn and the new figures are shown instead.
    const quote = require('./economy').withdrawalQuote(db, auth.user, cents);
    if (body.quotedPayoutCents !== undefined && String(body.quotedPayoutCents) !== String(quote.payoutCents)) return redirect(res, '/wallet?msg=' + encodeURIComponent('The fee changed. Withdrawing ' + require('./economy').usd(cents) + ' now costs ' + require('./economy').usd(quote.tokenbloxFeeCents + quote.withholdingCents) + ' and pays you ' + require('./economy').usd(quote.payoutCents) + '. Check and confirm again.') + '#real-money'), true;
    const r = require('./cash').requestWithdrawal(db, auth.user, cents, { requestKey: String(body.requestKey || '').slice(0, 80) || null, req });
    if (!r.error || body.acceptWithdrawTerms === '1') saveDb(db);
    return redirect(res, '/wallet?msg=' + encodeURIComponent(r.error || (r.duplicate ? 'That withdrawal was already requested.' : 'Withdrawal requested. The money is reserved while it is processed.')) + '#real-money'), true;
  }
  const wCancel = pathname.match(/^\/wallet\/withdrawals\/(wdr_[a-f0-9]{16})\/cancel$/);
  if (req.method === 'POST' && wCancel) {
    const auth = requireUser(req, res, db); if (!auth) return true;
    const r = require('./cash').cancelWithdrawal(db, auth.user, wCancel[1]);
    if (!r.error) saveDb(db);
    return redirect(res, '/wallet?msg=' + encodeURIComponent(r.error || 'Withdrawal cancelled. The money is available again.') + '#real-money'), true;
  }

  // PayDo: unsigned notifications are only recorded here (lib/paydo.js confirms them later).
  if (req.method === 'POST' && pathname === '/api/payments/ipn/paydo') {
    const raw = await readRawBody(req);
    const r = require('./paydo').receiveIpn(db, raw, require('./security').clientIp(req));
    if (r.status === 200 || r.status === 403) saveDb(db);
    res.writeHead(r.status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(r.status === 200 ? 'OK' : r.message);
    return true;
  }
  // PayDo checkout: the invoice is created here, on a GET, because POST handlers never wait
  // for the network. One invoice per order: a second visit reuses it.
  const payView = pathname.match(/^\/wallet\/orders\/(ord_[a-f0-9]{16})\/pay$/);
  if (payView && req.method === 'GET') {
    const auth = requireUser(req, res, db); if (!auth) return true;
    const order = (db.finance?.orders || []).find((o) => o.id === payView[1]);
    if (!order || order.userId !== auth.user.id) return send(res, 404, ctx.views.errorPage({ status: 404, user: auth.user })), true;
    const paydo = require('./paydo');
    // After a network wait the shared data may have been reloaded: change and save the current copy.
    const fresh = () => { const live = require('./store').loadDb(); return { live, o: (live.finance?.orders || []).find((x) => x.id === order.id) }; };
    const back = (msg) => (redirect(res, '/wallet/orders/' + order.id + (msg ? '?msg=' + encodeURIComponent(msg) : '')), true);
    // Checkout never opens while Token sales are off (switched off or paused after the order was made).
    if (order.status === 'created' && ['tokens', 'giftcard'].includes(order.kind) && !fa.tokenSalesActive(db)) return back('Buying Tokens is paused right now. Nothing was charged.');
    if (order.provider === 'xsolla' && order.status === 'created') {
      // Xsolla: a server-side Pay Station token (valid 24 hours), reused while it is fresh.
      const xsolla = require('./xsolla');
      if (order.xsollaToken && Date.now() - Date.parse(order.xsollaTokenAt || 0) < 23 * 3600000) return redirect(res, xsolla.payStationUrl(order.xsollaToken)), true;
      if (invoiceInFlight.has(order.id)) return back('Your payment page is being prepared. Try again in a moment.');
      invoiceInFlight.add(order.id);
      let r;
      try { r = await xsolla.createToken(order, auth.user, { req, profile: fa.settings(db).xsollaRequestProfile }); } finally { invoiceInFlight.delete(order.id); }
      if (r.error) {
        // Xsolla's own error (code, message, request id) is kept on the order for the owner and
        // Xsolla support; the player sees a plain message.
        console.error('[xsolla] checkout for ' + order.id + ' failed:', JSON.stringify(r.detail || r.error));
        await require('./security').serialize(async () => { const { live, o } = fresh(); if (!o) return; o.xsollaError = { at: new Date().toISOString(), message: r.error, ...(r.detail || {}) }; saveDb(live); });
        return back(xsolla.playerMessage(r, order.id));
      }
      await require('./security').serialize(async () => { const { live, o } = fresh(); if (!o) return; o.xsollaToken = r.token; o.xsollaTokenAt = new Date().toISOString(); delete o.xsollaError; if (r.orderId && !o.xsollaOrderId) o.xsollaOrderId = r.orderId; saveDb(live); });
      return redirect(res, r.url), true;
    }
    if (order.provider !== 'paydo' || order.status !== 'created') return back('');
    if (order.providerInvoiceId) return redirect(res, paydo.checkoutUrl(order.providerInvoiceId)), true;
    if (invoiceInFlight.has(order.id)) return back('Your payment page is being prepared. Try again in a moment.');
    invoiceInFlight.add(order.id);
    let r;
    try { r = await paydo.createInvoice(order); } finally { invoiceInFlight.delete(order.id); }
    if (r.error) { console.error('[paydo]', r.error); return back('The payment page could not be opened. Nothing was charged. Try again in a minute, or contact Support if it keeps happening.'); }
    const invoiceId = await require('./security').serialize(async () => {
      const { live, o } = fresh(); if (!o) return r.invoiceId;
      if (!o.providerInvoiceId) { o.providerInvoiceId = r.invoiceId; o.invoiceCreatedAt = new Date().toISOString(); saveDb(live); }
      return o.providerInvoiceId;
    });
    return redirect(res, paydo.checkoutUrl(invoiceId)), true;
  }

  const orderView = pathname.match(/^\/wallet\/orders\/(ord_[a-f0-9]{16})$/);
  if (orderView && req.method === 'GET') {
    const auth = requireUser(req, res, db); if (!auth) return true;
    const order = (db.finance?.orders || []).find((o) => o.id === orderView[1]);
    if (!order || order.userId !== auth.user.id) return send(res, 404, ctx.views.errorPage({ status: 404, user: auth.user })), true;
    return send(res, 200, views.orderPage(db, auth.user, order, url.searchParams.get('msg') || '')), true;
  }
  // The player's own balance correction (owner adjustment), with the 30-day appeal.
  const adjView = pathname.match(/^\/wallet\/adjustments\/(adj_[a-f0-9]{16})$/);
  if (adjView && req.method === 'GET') {
    const auth = requireUser(req, res, db); if (!auth) return true;
    const a = require('./adjustments').list(db).find((x) => x.id === adjView[1]);
    if (!a || a.userId !== auth.user.id) return send(res, 404, ctx.views.errorPage({ status: 404, user: auth.user })), true;
    return send(res, 200, require('./playerFinancehtml').adjustmentPage(db, auth.user, a, url.searchParams.get('msg') || '')), true;
  }
  return false;
}

// Country rules (phase F7). If they cannot be checked, money features are blocked (fail closed).
function countryBlock(db, req, user, feature) {
  try { return require('./countries').blockMessage(db, req, user, feature); } catch { return 'Purchases are not available in your country yet.'; }
}

module.exports = { handle };
