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
//   POST /api/payments/webhook/plisio      Plisio status callbacks (hash-checked hints; lib/plisio.js
//                                          confirms each payment through Plisio's API before crediting)
//   GET  /wallet/orders/:id/pay            also creates the Plisio invoice and opens Plisio's page
//   POST /wallet/orders/:id/cancel         the player gives up on a payment and can start again
// Purchases stay closed while real money is off (Admin → Finance launch conditions).
const payments = require('./payments');
const fa = require('./financeAdmin');
const views = require('./paymenthtml');
const cardRisk = require('./cardRisk');

const invoiceInFlight = new Set();
// Opening payment pages is paced instead of counted (there is no limit on payment attempts):
// one page is prepared per player at a time, at most CHECKOUT_PARALLEL across the site, and a
// player who opened BURST_COUNT pages within BURST_MS waits BURST_GAP_MS between new ones (an
// ordinary player retrying never gets there; a script creating invoices does).
const playersInFlight = new Set();
const CHECKOUT_PARALLEL = 8, BURST_COUNT = 10, BURST_MS = 10 * 60000, BURST_GAP_MS = 30000;
function checkoutGate(db, user, nowMs = Date.now()) {
  if (playersInFlight.has(user.id)) return 'Your payment page is being prepared. Try again in a moment.';
  if (invoiceInFlight.size >= CHECKOUT_PARALLEL) return 'Many payments are being started right now. Nothing was charged. Try again in a few seconds.';
  const opened = (db.finance?.orders || []).filter((o) => o.userId === user.id && o.checkoutStartedAt && nowMs - Date.parse(o.checkoutStartedAt) < BURST_MS).map((o) => Date.parse(o.checkoutStartedAt));
  if (opened.length >= BURST_COUNT) { const wait = Math.ceil((Math.max(...opened) + BURST_GAP_MS - nowMs) / 1000); if (wait > 0) return 'You opened many payment pages in a short time. Nothing was charged. Wait ' + wait + ' seconds before opening another one.'; }
  return '';
}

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
  // Plisio: the callback is checked (verify_hash) and recorded; nothing is credited here.
  if (hook && req.method === 'POST' && hook[1] === 'plisio') {
    const raw = await readRawBody(req);
    const r = require('./plisio').receiveCallback(db, raw, req.headers, require('./security').clientIp(req));
    if (r.save) saveDb(db);
    res.writeHead(r.status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(r.status === 200 ? 'OK' : r.message);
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
    // "plisio:BTC" / "plisio:USDT": the Crypto option and the coin the player picked.
    const [providerName, coin] = String(body.provider || '').split(':');
    // The owner's Plisio live test is the one purchase allowed while Token sales are closed
    // (lib/plisio.js ownerBypass: owner only, PLISIO_OWNER_TEST on, not paused). Public Plisio
    // (PLISIO_PUBLIC) is a provider like any other: it needs Token sales on. createOrder checks
    // the same rules again.
    const ownerTest = providerName === 'plisio' && require('./plisio').ownerBypass(db, auth.user);
    if (!open && !ownerTest) return redirect(res, popup('Buying Tokens is not available yet. Nothing was charged.')), true;
    const blocked = countryBlock(db, req, auth.user, body.kind === 'giftcard' ? 'giftcard_purchase' : 'token_purchase');
    if (blocked) return redirect(res, popup(blocked)), true;
    if (body.acceptTerms !== '1') return redirect(res, popup('Accept the payment and wallet terms to continue.')), true;
    const version = require('./terms').accept(db, auth.user, 'payments', req);
    const r = payments.createOrder(db, auth.user, { packageId: String(body.packageId || ''), kind: body.kind === 'giftcard' ? 'giftcard' : 'tokens', providerName, coin: coin || null, termsVersion: version });
    if (r.error) return redirect(res, popup(r.error)), true;
    // r.reused: the same purchase was already waiting, so its payment page opens again.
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
    // Bitcoin payout method: the price the page showed must be signed, unexpired and give the same
    // BTC amount the player confirmed (lib/btcPayout.js); otherwise the new amount is shown instead.
    let btcQuote = null;
    const dest = (auth.user.payoutDestinations || []).find((d) => d.verifiedAt && !d.removedAt);
    if (dest?.provider === 'manual_btc') {
      const btcPayout = require('./btcPayout'), btc = require('./btc');
      const q = btcPayout.readQuote(auth.user, body.btcQuote);
      if (q.error) return redirect(res, '/wallet?msg=' + encodeURIComponent(q.error) + '#real-money'), true;
      const sats = btc.satsFor(quote.payoutCents, q.usdPerBtcCents);
      if (String(body.quotedSats || '') !== String(sats)) return redirect(res, '/wallet?msg=' + encodeURIComponent('The Bitcoin amount changed. Withdrawing ' + require('./economy').usd(cents) + ' now pays you ' + btc.btcText(sats) + ' BTC. Check and confirm again.') + '#real-money'), true;
      btcQuote = q;
    }
    const r = require('./cash').requestWithdrawal(db, auth.user, cents, { requestKey: String(body.requestKey || '').slice(0, 80) || null, req, btcQuote });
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

  // "Cancel this payment" on the order page: the player can start again at once (lib/payments.js
  // abandonOrder). A payment already sent on an open invoice is still credited once.
  const oCancel = pathname.match(/^\/wallet\/orders\/(ord_[a-f0-9]{16})\/cancel$/);
  if (req.method === 'POST' && oCancel) {
    const auth = requireUser(req, res, db); if (!auth) return true;
    await parseBody(req);
    if (invoiceInFlight.has(oCancel[1])) return redirect(res, '/wallet/orders/' + oCancel[1] + '?msg=' + encodeURIComponent('The payment page is being prepared. Try again in a moment.')), true;
    const r = payments.abandonOrder(db, auth.user, oCancel[1]);
    if (r.error) return redirect(res, '/wallet/orders/' + oCancel[1] + '?msg=' + encodeURIComponent(r.error)), true;
    saveDb(db);
    const msg = r.cancelled ? 'Payment cancelled. Nothing was charged. Choose a package to try again.' : 'Payment cancelled. If you already sent money to that invoice, it is still added once it is confirmed. Choose a package to try again.';
    return redirect(res, '/wallet?buy=1&msg=' + encodeURIComponent(msg)), true;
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
    const plisio = require('./plisio');
    const ownerTest = order.provider === 'plisio' && plisio.ownerBypass(db, auth.user);
    if (order.status === 'created' && ['tokens', 'giftcard'].includes(order.kind) && !fa.tokenSalesActive(db) && !ownerTest) return back('Buying Tokens is paused right now. Nothing was charged.');
    if (order.status === 'created' && order.abandonedAt) return back('You cancelled this payment. Start a new one from the wallet.');
    // Before asking a provider for a new payment page: pace it (checkoutGate), then mark the order
    // as opened and save that first, so it is never cancelled as unopened while the provider may
    // already hold an invoice for it. Afterwards the page is shown only if the order still waits.
    // Card providers (lib/cardRisk.js) also have card-testing limits per player, sign-in, network
    // and risk signals; crypto (Plisio) only has the pacing above.
    const card = cardRisk.isCardProvider(order.provider);
    const marks = card ? cardRisk.marksFor(req, auth) : {};
    const startCheckout = async () => {
      const why = checkoutGate(db, auth.user);
      if (why) return why;
      if (card) {
        const risk = cardRisk.checkoutProblem(db, auth.user, marks);
        if (risk) {
          await require('./security').serialize(async () => { const { live: d } = fresh(); const u = d.users.find((x) => x.id === auth.user.id); if (u && cardRisk.noteRefusal(d, u, risk)) saveDb(d); });
          return risk;
        }
      }
      playersInFlight.add(auth.user.id); invoiceInFlight.add(order.id);
      const okToGo = await require('./security').serialize(async () => {
        const { live: d, o } = fresh(); if (!o || o.status !== 'created' || o.abandonedAt) return false;
        // Checked again inside the one-at-a-time queue: two tabs cannot both pass the last free slot.
        if (card && !o.checkoutStartedAt) { const u = d.users.find((x) => x.id === auth.user.id); const risk = u ? cardRisk.checkoutProblem(d, u, marks) : 'Sign in again.'; if (risk) return risk; }
        if (!o.checkoutStartedAt) { o.checkoutStartedAt = new Date().toISOString(); if (card) { o.checkoutNet = marks.net || null; o.checkoutSession = marks.session || null; } saveDb(d); }
        return true;
      });
      if (okToGo !== true) { playersInFlight.delete(auth.user.id); invoiceInFlight.delete(order.id); return typeof okToGo === 'string' ? okToGo : 'This payment was cancelled. Start a new one from the wallet.'; }
      return '';
    };
    const endCheckout = () => { playersInFlight.delete(auth.user.id); invoiceInFlight.delete(order.id); };
    const stillWaiting = (o) => o && o.status === 'created' && !o.abandonedAt;
    if (order.provider === 'plisio' && order.status === 'created') {
      // Plisio: one invoice per order (reused while it has not expired), created here on a GET.
      // Checked again now: Plisio switched off, money paused, or (Tokens) not allowed any more.
      if (!plisio.allowedFor(db, auth.user, order.kind)) return back('Crypto payments are not available right now. Nothing was charged.');
      const live = plisio.openInvoice(order);
      if (live) return redirect(res, live), true;
      if (order.plisio?.txnId) return back('This crypto invoice has expired. Nothing more can be paid on it; start a new purchase from the wallet.');
      if (invoiceInFlight.has(order.id)) return back('Your payment page is being prepared. Try again in a moment.');
      const gate = await startCheckout(); if (gate) return back(gate);
      let r;
      try { r = await plisio.createInvoice(order, auth.user); } finally { endCheckout(); }
      if (r.error) {
        console.error('[plisio] invoice for ' + order.id + ' failed: ' + r.error);
        await require('./security').serialize(async () => { const { live: d, o } = fresh(); if (!o) return; o.plisioError = { at: new Date().toISOString(), message: String(r.error).slice(0, 300) }; saveDb(d); });
        return back('The crypto payment page could not be opened. No payment has been confirmed for this order. Try again in a minute, or contact Support if it keeps happening.');
      }
      // The invoice is stored even if the order was cancelled meanwhile (so a payment to it would
      // still be recognised), but its page is only opened for an order that still waits.
      const url2 = await require('./security').serialize(async () => {
        const { live: d, o } = fresh(); if (!o) return null;
        if (!o.plisio?.txnId && o.status === 'created') { o.plisio = r.record; delete o.plisioError; saveDb(d); }
        return stillWaiting(o) ? plisio.openInvoice(o) : null;
      });
      if (!url2) return back('This payment was cancelled or has ended. Start a new one from the wallet.');
      return redirect(res, url2), true;
    }
    if (order.provider === 'xsolla' && order.status === 'created') {
      // Xsolla: a server-side Pay Station token (valid 24 hours), reused while it is fresh.
      const xsolla = require('./xsolla');
      if (order.xsollaToken && Date.now() - Date.parse(order.xsollaTokenAt || 0) < 23 * 3600000) return redirect(res, xsolla.payStationUrl(order.xsollaToken)), true;
      if (invoiceInFlight.has(order.id)) return back('Your payment page is being prepared. Try again in a moment.');
      const gate = await startCheckout(); if (gate) return back(gate);
      let r;
      try { r = await xsolla.createToken(order, auth.user, { req, profile: fa.settings(db).xsollaRequestProfile }); } finally { endCheckout(); }
      if (r.error) {
        // Xsolla's own error (code, message, request id) is kept on the order for the owner and
        // Xsolla support; the player sees a plain message.
        console.error('[xsolla] checkout for ' + order.id + ' failed:', JSON.stringify(r.detail || r.error));
        await require('./security').serialize(async () => { const { live, o } = fresh(); if (!o) return; o.xsollaError = { at: new Date().toISOString(), message: r.error, ...(r.detail || {}) }; saveDb(live); });
        return back(xsolla.playerMessage(r, order.id));
      }
      const go = await require('./security').serialize(async () => { const { live, o } = fresh(); if (!o) return false; o.xsollaToken = r.token; o.xsollaTokenAt = new Date().toISOString(); delete o.xsollaError; if (r.orderId && !o.xsollaOrderId) o.xsollaOrderId = r.orderId; saveDb(live); return stillWaiting(o); });
      if (!go) return back('This payment was cancelled or has ended. Start a new one from the wallet.');
      return redirect(res, r.url), true;
    }
    if (order.provider !== 'paydo' || order.status !== 'created') return back('');
    if (order.providerInvoiceId) return redirect(res, paydo.checkoutUrl(order.providerInvoiceId)), true;
    if (invoiceInFlight.has(order.id)) return back('Your payment page is being prepared. Try again in a moment.');
    const gate = await startCheckout(); if (gate) return back(gate);
    let r;
    try { r = await paydo.createInvoice(order); } finally { endCheckout(); }
    if (r.error) { console.error('[paydo]', r.error); return back('The payment page could not be opened. No payment has been confirmed for this order. Try again in a minute, or contact Support if it keeps happening.'); }
    const invoiceId = await require('./security').serialize(async () => {
      const { live, o } = fresh(); if (!o) return null;
      if (!o.providerInvoiceId) { o.providerInvoiceId = r.invoiceId; o.invoiceCreatedAt = new Date().toISOString(); saveDb(live); }
      return stillWaiting(o) ? o.providerInvoiceId : null;
    });
    if (!invoiceId) return back('This payment was cancelled or has ended. Start a new one from the wallet.');
    return redirect(res, paydo.checkoutUrl(invoiceId)), true;
  }

  if (pathname === '/wallet/orders' && req.method === 'GET') {
    const auth = requireUser(req, res, db); if (!auth) return true;
    return send(res, 200, views.ordersPage(db, auth.user)), true;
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
