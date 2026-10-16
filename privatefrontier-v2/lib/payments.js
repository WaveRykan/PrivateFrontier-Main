// Payments (docs/financial/FINANCIAL_SYSTEM.md section 7, phase F4).
//
// No real provider is connected: TokenBlox has no written approval from any payment provider,
// so liveProviderConfigured() is false and the purchase pages stay closed (real money is off).
// The machinery below is complete and tested with "testpay", a test-only provider that exists
// only outside production and only when TESTPAY_WEBHOOK_SECRET is set.
//
// Flow: the server creates an order (price, Tokens and terms version decided on the server),
// the player pays on the provider's own page, and the provider sends a signed webhook. Only a
// verified, never-seen-before event can move an order forward, and every step is idempotent:
//   created → captured → settled → cleared            (normal)
//   captured|settled|cleared → refunded | charged_back (money went back to the payer)
//   any paid state → disputed → dispute_won (back to where it was) | charged_back
// Captured: Tokens arrive as "Purchased (clearing)" (funded_pending). Settled + the clearing
// window with no dispute: they become "Purchased" (funded). A refund or chargeback takes the
// order's Tokens back as far as the player still has them; anything already spent becomes a
// recorded exposure and the account goes on hold until nothing is owed (or staff lift it).
// Balances are never edited by hand.
const crypto = require('crypto');
const { id, now, money, audit, notify, appendLedger } = require('./store');
const journal = require('./journal');

// ---------------- providers ----------------
function testpayEnabled() { return process.env.NODE_ENV !== 'production' && String(process.env.TESTPAY_WEBHOOK_SECRET || '').length >= 16; }
const PROVIDERS = {
  testpay: {
    label: 'Test provider (development only)',
    live: false,
    enabled: testpayEnabled,
    // Signature: hex HMAC-SHA256 of "<timestamp>.<raw body>" in the X-Testpay-Signature header
    // as "t=<unix seconds>,v1=<hex>". Older than 5 minutes is refused (replay).
    verify(raw, headers, nowMs = Date.now()) {
      const secret = String(process.env.TESTPAY_WEBHOOK_SECRET || '');
      const header = String(headers['x-testpay-signature'] || '');
      const parts = Object.fromEntries(header.split(',').map((p) => p.split('=').map((x) => x.trim())));
      const t = Number(parts.t), v1 = String(parts.v1 || '');
      if (!secret || !Number.isFinite(t) || !/^[a-f0-9]{64}$/.test(v1)) return { error: 'missing or malformed signature' };
      if (Math.abs(nowMs / 1000 - t) > 300) return { error: 'signature too old (replay?)' };
      const want = crypto.createHmac('sha256', secret).update(t + '.' + raw).digest('hex');
      if (!crypto.timingSafeEqual(Buffer.from(want), Buffer.from(v1))) return { error: 'bad signature' };
      let body;
      try { body = JSON.parse(raw); } catch { return { error: 'bad JSON' }; }
      return { event: body };
    },
    checkoutUrl(order) { return '/wallet/orders/' + order.id; }
  },
  // Xsolla (October 2026: Xsolla declined TokenBlox), PayDo (October 2026: removed by owner
  // decision) and Plisio (October 2026: replaced by NOWPayments) are not providers any more, so
  // nothing can be bought, paid or confirmed through them. Orders, payment events and journal
  // entries they made before stay as they are and are read like any other provider's
  // ("provider:plisio:…" accounts, order.provider 'xsolla' / 'paydo' / 'plisio'). An unpaid one
  // keeps its status: see RETIRED / discontinued. Plisio's open payments are settled, refunded
  // or returned by the owner in Admin → Finance → Plisio history (lib/plisioHistory.js).
  // NOWPayments crypto invoices (lib/nowpayments.js): BTC, USDT ERC-20, and SOL, USDC and USDT on
  // Solana (each only while its payout wallet is set), the only crypto
  // provider. A live provider for players only with NOWPAYMENTS_PUBLIC=1 (and then still only
  // while Token sales are on); with NOWPAYMENTS_OWNER_TEST=1 alone it is the owner's live test and
  // never counts as live. Business deposits (kind 'capital') are the owner's alone. Its signed
  // notifications are only hints; every payment is confirmed through NOWPayments' authenticated
  // API by nowpayments.sync before Tokens are added.
  // The buyer pays NOWPayments' fees and the network fees directly (fee paid by user), so TokenBlox
  // never adds a surcharge for them or absorbs them (economy.purchaseFee).
  nowpayments: {
    label: 'Crypto (NOWPayments)',
    customerPaysFees: true,
    get live() { return require('./nowpayments').live(); },
    enabled: () => require('./nowpayments').enabled(),
    allowedFor: (db, user, kind) => require('./nowpayments').allowedFor(db, user, kind),
    verify() { return { error: 'NOWPayments notifications are handled by lib/nowpayments.js' }; },
    checkoutUrl(order) { return '/wallet/orders/' + order.id + '/pay'; }
  }
};
function provider(name) { const p = PROVIDERS[name]; return p && p.enabled() ? p : null; }
function liveProviderConfigured() { return Object.values(PROVIDERS).some((p) => p.live && p.enabled()); }
// A payout method that really pays players: the owner's manual USDT payouts (PAYOUTS_MANUAL_USDT)
// or a connected provider. The test payout never runs in production (cash.PAYOUTS).
function payoutProviderConfigured() { return Boolean(require('./cash').payoutProvider()); }
function kycProviderConfigured() { return require('./sandbox').on(); }

// ---------------- state ----------------
function fin(db) {
  const f = require('./financeAdmin').ensure(db);
  for (const k of ['orders', 'paymentEvents', 'holds', 'exposures']) if (!Array.isArray(f[k])) f[k] = [];
  return f;
}
const TRANSITIONS = {
  created: ['captured', 'failed', 'cancelled'],
  captured: ['settled', 'refunded', 'disputed', 'charged_back'],
  settled: ['cleared', 'refunded', 'disputed', 'charged_back'],
  cleared: ['refunded', 'disputed', 'charged_back'],
  disputed: ['dispute_won', 'refunded', 'charged_back'],
  dispute_won: ['cleared', 'refunded', 'disputed', 'charged_back'],
  // A failed attempt (declined card, anti-fraud reject) does not end the order: the player can
  // pay again in the same checkout, and that verified, amount-matched capture is accepted.
  failed: ['captured'], cancelled: [], refunded: [], charged_back: []
};
function canMove(order, to) { return (TRANSITIONS[order.status] || []).includes(to); }

// ---------------- packages and orders ----------------
// Packages live in settings.finance.packages: { id, tokens, priceCents, bonusTokens, active }.
// 1 Token = $1 of redeemable value. Owner decisions: the smallest package is 5 Tokens, and the
// owner sets every price in Admin → Finance (October 2026: 5 for $5.99, 10 for $12.99, 20 for
// $23.99, 50 for $56.99, 100 for $110.99). A price may be above the Tokens' value: $1 per Token
// is the backing the player is owed (never profit); the rest is TokenBlox's margin before fees
// and taxes. A price below the Tokens' value is refused. A bonus is only given when TokenBlox can back it from
// available business funds at the moment of payment (otherwise it is skipped and the order says
// so); it is never unbacked.
const MIN_PACKAGE_TOKENS = 500;       // 5 Tokens (Tokens are stored in 1/100 units)
function packages(db) { return (db.settings?.finance?.packages || []).filter((p) => p && p.active !== false); }
// What players can buy: active packages that pass every rule (an old package that breaks a
// rule stays listed for the owner in Admin → Finance, but is not sold).
function forSale(db) { return packages(db).filter((p) => !validatePackage(db, p)); }
function validatePackage(db, p) {
  if (!Number.isSafeInteger(p.priceCents) || p.priceCents < 100 || p.priceCents > 100000) return 'Package prices are $1 to $1,000.';
  if (!Number.isSafeInteger(p.tokens) || p.tokens < MIN_PACKAGE_TOKENS) return 'The smallest package is 5 Tokens.';
  if (p.priceCents < require('./finance').backingOf(db, p.tokens)) return 'A package cannot cost less than the value of its Tokens (1 Token = $1).';
  if (!Number.isSafeInteger(p.bonusTokens || 0) || (p.bonusTokens || 0) < 0) return 'The bonus must be 0 or more.';
  return '';
}
// The part of an order's price that backs its Tokens (owed to the player, never profit) and the
// part that is TokenBlox's margin before fees and taxes. Other orders back their whole price.
function backingCents(db, order) {
  return order.kind === 'tokens' || order.kind === 'giftcard' ? Math.min(order.priceCents, require('./finance').backingOf(db, order.tokens)) : order.priceCents;
}
function markupCents(db, order) { return order.priceCents - backingCents(db, order); }
// What a package costs above its Tokens' $1 value (shown to the buyer as TokenBlox's fee).
function packageFeeCents(db, pkg) { return Math.max(0, pkg.priceCents - require('./finance').backingOf(db, pkg.tokens)); }
function setPackages(db, owner, list) {
  const clean = [];
  for (const raw of list) {
    const p = { id: /^pkg_[a-z0-9]{1,20}$/.test(String(raw.id || '')) ? raw.id : id('pkg').slice(0, 20), priceCents: Math.round(Number(raw.price) * 100), tokens: Math.round(Number(raw.tokens) * 100), bonusTokens: Math.round(Number(raw.bonus || 0) * 100), active: raw.active !== false };
    const err = validatePackage(db, p);
    if (err) return { error: err };
    clean.push(p);
  }
  const before = db.settings.finance?.packages || [];
  db.settings.finance = { ...(db.settings.finance || {}), packages: clean };
  audit(db, { actorUserId: owner.id, action: 'finance_packages_updated', targetType: 'settings', targetId: 'packages', before, after: clean });
  return { ok: true };
}

// Things TokenBlox sells directly for money (no Tokens in between): VIP and shop items.
function product(db, sku) {
  const shop = require('./shop');
  if (sku === 'vip') { const s = shop.shopSettings(db); return { sku, name: 'VIP for ' + s.vipDays + ' days', priceCents: s.vipCents, category: 'vip', deferDays: s.vipDays }; }
  const m = /^item:([a-z]+):([A-Za-z0-9_-]+)$/.exec(String(sku || ''));
  if (m) { const item = shop.findItem(m[1], m[2]); if (item && !item.hidden && shop.onSale(item, Date.now(), db)) return { sku, name: item.name, priceCents: shop.priceFor(item, Date.now(), db).priceCents, category: 'shop', deferDays: 0 }; }
  return null;
}

// kind 'tokens' (for yourself), 'giftcard' (a single-use code for someone else), 'product'
// (VIP or a shop item paid directly) or 'capital' (the owner paying business money in).
// Price, fee and tax are decided here on the server; the provider must confirm exactly the total.
function createOrder(db, user, { packageId, kind = 'tokens', providerName, termsVersion, sku = null, amountCents = null, coin = null }) {
  const economy = require('./economy'), roles = require('./roles');
  kind = ['tokens', 'giftcard', 'product', 'capital'].includes(kind) ? kind : 'tokens';
  let base, tokens = 0, bonus = 0, pkg = null, prod = null;
  if (kind === 'capital') {
    if (!roles.isOwner(user)) return { error: 'Only the owner can pay money into the business.' };
    base = Math.round(Number(amountCents));
    if (!Number.isSafeInteger(base) || base < 100 || base > 10000000) return { error: 'Business deposits are $1 to $100,000.' };
  } else if (kind === 'product') {
    prod = product(db, sku);
    if (!prod) return { error: 'That product is not on sale.' };
    base = prod.priceCents;
  } else {
    pkg = packages(db).find((x) => x.id === packageId);
    if (!pkg) return { error: 'That package is not on sale.' };
    if (validatePackage(db, pkg)) return { error: 'That package is not available right now.' };
    base = pkg.priceCents; tokens = pkg.tokens; bonus = pkg.bonusTokens || 0;
  }
  if (!provider(providerName)) return { error: 'That payment method is not available.' };
  // Providers limited to some accounts or kinds (NOWPayments: business deposits are the owner's, and
  // without public mode Tokens are the owner's live test) are refused here, on the server,
  // whatever the page showed.
  if (PROVIDERS[providerName].allowedFor && !PROVIDERS[providerName].allowedFor(db, user, kind)) return { error: 'That payment method is not available.' };
  let cryptoCoin = null;
  if (providerName === 'nowpayments') {
    if (kind !== 'tokens' && kind !== 'capital') return { error: 'Crypto pays for Token packages only.' };
    // Tokens for players only while Token sales are on (the routes check it first; this is the
    // same rule again, on the server); the owner's live test is the one exception.
    const np = require('./nowpayments');
    if (kind === 'tokens' && !require('./financeAdmin').tokenSalesActive(db) && !np.ownerBypass(db, user)) return { error: 'Buying Tokens is not available yet. Nothing was charged.' };
    cryptoCoin = np.coin(coin);
    if (!cryptoCoin) return { error: 'Choose one of the crypto options shown.' };
    // Only a coin whose payout wallet is set (NOWPayments would otherwise convert it and send it elsewhere).
    if (!np.walletAddress(cryptoCoin.id)) return { error: cryptoCoin.label + ' is not available right now. Choose another crypto option.' };
    // NOWPayments' minimum for the coin, when known (the payment page checks it again).
    const min = np.knownMinimum(cryptoCoin.id);
    if (np.belowMinimum({ totalCents: base }, min)) return { error: np.minimumText(cryptoCoin, min) };
  }
  if (!termsVersion) return { error: 'Accept the payment terms first.' };
  if (onHold(db, user.id)) return { error: 'Your account has a payment hold. Contact support.' };
  const f = fin(db);
  // There is no limit on how often a player may try to pay (owner decision, October 2026). Spam
  // is handled where it costs something: an identical retry reuses the order still waiting for
  // it (below), and opening payment pages is paced in lib/paymentRoutes.js (checkoutGate).
  const fee = economy.purchaseFee(db, user, providerName, base);
  const surcharge = kind === 'capital' ? 0 : fee.surchargeCents;
  // A fee TokenBlox absorbs must be paid from money it really has, so the Tokens stay fully backed.
  if (kind !== 'capital' && fee.absorbedCents > 0) { const problem = economy.fundingProblem(db, fee.absorbedCents); if (problem) return { error: 'Buying Tokens is temporarily unavailable. Nothing was charged.' }; }
  const tax = kind === 'capital' ? { cents: 0, country: null } : economy.taxFor(db, user, base, kind === 'giftcard' ? 'giftcards' : kind === 'product' ? 'products' : 'tokens');
  // Trying the same purchase again (same thing, method, coin, price, fee, tax and terms) goes
  // back to the order already waiting for it while its payment page can still be paid, so a
  // retry never makes a second invoice for the same purchase.
  const same = f.orders.filter((o) => o.userId === user.id && o.status === 'created' && !o.abandonedAt && o.provider === providerName && o.kind === kind && (o.packageId || null) === (pkg?.id || null) && (o.sku || null) === (prod?.sku || null) && (o.cryptoCoin || null) === (cryptoCoin?.id || null) && o.priceCents === base && o.surchargeCents === surcharge && o.taxCents === tax.cents && totalOf(o) === base + surcharge + tax.cents && o.termsVersion === termsVersion && reusable(o)).pop();
  if (same) return { order: same, url: PROVIDERS[providerName].checkoutUrl(same), reused: true };
  // Other orders of this player that never reached a payment page are replaced by this one: no
  // payment can arrive for them, so they are cancelled instead of staying "waiting" forever.
  for (const o of f.orders) if (o.userId === user.id && o.status === 'created' && !checkoutOpened(o) && canMove(o, 'cancelled')) { setStatus(o, 'cancelled', Date.now()); o.cancelReason = 'replaced'; }
  const order = { id: id('ord'), userId: user.id, kind, packageId: pkg?.id || null, sku: prod?.sku || null, productName: prod?.name || null, tokens, bonusTokens: bonus, priceCents: base, surchargeCents: surcharge, taxCents: tax.cents, taxCountry: tax.country, buyerCountry: require('./countries').residence(user) || null, feeEstimateCents: fee.estimateCents, totalCents: base + surcharge + tax.cents, currency: 'USD', provider: providerName, ...(cryptoCoin ? { cryptoCoin: cryptoCoin.id } : {}), status: 'created', termsVersion, createdAt: now(), history: [{ status: 'created', at: now() }] };
  f.orders.push(order);
  audit(db, { actorUserId: user.id, action: 'order_created', targetType: 'order', targetId: order.id, after: { kind: order.kind, priceCents: base, surchargeCents: surcharge, taxCents: tax.cents, totalCents: order.totalCents, tokens: order.tokens, sku: order.sku, provider: providerName } });
  return { order, url: PROVIDERS[providerName].checkoutUrl(order) };
}
function totalOf(order) { return Number(order.totalCents || order.priceCents); }

// ---------------- retries and unfinished orders ----------------
// Has the provider been asked for a payment page (invoice, token) for this order? Until then no
// payment can arrive for it. A request still being made counts as opened (lib/paymentRoutes.js
// marks it before calling the provider). Only providers with a payment page of their own are
// handled this way; the test provider (sandbox) is paid from the order page and never changes.
// Historical Xsolla, PayDo and Plisio orders (all removed) are not in the list, so no cleanup ever
// changes them.
const CHECKOUT_PROVIDERS = ['nowpayments'];
function checkoutOpened(o) { return !CHECKOUT_PROVIDERS.includes(o.provider) || Boolean(o.checkoutStartedAt || o.nowpayments?.invoiceId || o.providerInvoiceId); }
// Can a retry of the same purchase go back to this order? NOWPayments: while its invoice may still
// be reused (or before it exists).
const REUSE_MS = 3600000;
function reusable(o, nowMs = Date.now()) {
  if (!CHECKOUT_PROVIDERS.includes(o.provider)) return false;
  if (o.provider === 'nowpayments') return o.nowpayments?.invoiceId ? Boolean(require('./nowpayments').openInvoice(o, nowMs)) : nowMs - Date.parse(o.createdAt) < REUSE_MS;
  return nowMs - Date.parse(o.createdAt) < REUSE_MS;
}
// The player gives up on a payment ("Cancel this payment" on the order page). An order whose
// payment page was never opened is cancelled at once. One that has an invoice stays watched: a
// payment the player already sent is still confirmed and credited once, as usual; it is only
// never offered again, and it ends as failed when the provider says the invoice expired.
function abandonOrder(db, user, orderId, nowMs = Date.now()) {
  const o = fin(db).orders.find((x) => x.id === orderId && x.userId === user.id);
  if (!o || o.status !== 'created') return { error: 'This payment can no longer be cancelled.' };
  // A historical Xsolla, PayDo or Plisio order is never changed (all were removed; whether it was
  // paid cannot be checked here).
  if (RETIRED[o.provider]) return { error: discontinued(o) };
  if (!checkoutOpened(o)) {
    setStatus(o, 'cancelled', nowMs); o.cancelReason = 'player';
    audit(db, { actorUserId: user.id, action: 'order_cancelled', targetType: 'order', targetId: o.id, after: { status: o.status } });
    return { ok: true, cancelled: true, order: o };
  }
  if (!o.abandonedAt) {
    o.abandonedAt = new Date(nowMs).toISOString();
    audit(db, { actorUserId: user.id, action: 'order_abandoned', targetType: 'order', targetId: o.id, after: { provider: o.provider } });
  }
  return { ok: true, cancelled: false, order: o };
}
// Server tick: orders that never reached a payment page are cancelled after a day (nothing can
// be paid on them). Orders with an invoice are left to their provider's own checks.
const UNOPENED_MS = 86400000;
function expireUnopened(db, nowMs = Date.now()) {
  let n = 0;
  for (const o of fin(db).orders) if (o.status === 'created' && !checkoutOpened(o) && nowMs - Date.parse(o.createdAt) > UNOPENED_MS && canMove(o, 'cancelled')) { setStatus(o, 'cancelled', nowMs); o.cancelReason = 'never_opened'; n++; }
  return n;
}

// ---------------- webhooks ----------------
// Verifies, de-duplicates and applies one provider event. Returns { status, message } for the
// HTTP answer. Nothing here awaits the network (POSTs are serialized).
function receiveWebhook(db, providerName, raw, headers, nowMs = Date.now()) {
  const p = provider(providerName);
  if (!p) return { status: 404, message: 'Unknown provider.' };
  const v = p.verify(raw, headers, nowMs);
  const security = require('./security');
  if (v.error) {
    security.logEvent(db, { type: 'payment_webhook_refused', severity: 'high', detail: providerName + ' webhook refused: ' + v.error });
    return { status: 401, message: 'Signature check failed.' };
  }
  const ev = v.event || {};
  const eventId = String(ev.id || '');
  if (!/^[A-Za-z0-9_.:-]{6,100}$/.test(eventId)) return { status: 400, message: 'Missing event id.' };
  const r = applyVerified(db, providerName, { ...ev, eventId }, nowMs);
  // A refused but authentic event is still acknowledged so the provider does not retry it
  // forever; it is kept for reconciliation.
  return { status: 200, message: r.duplicate ? 'Already processed.' : r.applied ? 'Applied.' : 'Recorded, not applied.' };
}

// Applies one event whose authenticity is already established: a signed webhook (above) or a
// record fetched from the provider's authenticated API (lib/nowpayments.js). Each provider event id
// is applied at most once; every event is kept for reconciliation.
function applyVerified(db, providerName, ev, nowMs = Date.now()) {
  const eventId = String(ev.eventId || '');
  if (!/^[A-Za-z0-9_.:-]{6,140}$/.test(eventId)) return { error: 'missing event id' };
  const f = fin(db);
  // An applied event makes later copies duplicates. A refused one is kept under its own id
  // (eventId#refused-<record>) with a fingerprint of its content: the very same event sent again
  // is a duplicate (and stays refused), but different content under that id is checked afresh,
  // so a refused message can never block the genuine one that follows.
  if (f.paymentEvents.some((e) => e.provider === providerName && e.eventId === eventId)) return { duplicate: true };
  const fingerprint = require('crypto').createHash('sha256').update(JSON.stringify([ev.type, ev.orderId, ev.txnId, Number(ev.amountCents), ev.currency, ev.destinationId || null, Number(ev.feeCents || 0)])).digest('hex').slice(0, 32);
  if (f.paymentEvents.some((e) => e.provider === providerName && e.fingerprint === fingerprint && String(e.eventId).startsWith(eventId + '#refused-'))) return { duplicate: true, refused: true };
  const record = { id: id('pev'), provider: providerName, eventId, fingerprint, type: String(ev.type || ''), orderId: String(ev.orderId || ''), txnId: String(ev.txnId || ''), destinationId: ev.destinationId ? String(ev.destinationId) : null, amountCents: Number(ev.amountCents), currency: String(ev.currency || ''), feeCents: Number(ev.feeCents || 0), receivedAt: new Date(nowMs).toISOString() };
  const r = applyEvent(db, record, nowMs);
  record.result = r.error ? 'refused: ' + r.error : 'applied';
  if (r.error) record.eventId = eventId + '#refused-' + record.id;
  f.paymentEvents.push(record);
  if (r.error) require('./security').logEvent(db, { type: 'payment_event_refused', severity: 'high', detail: providerName + ' event ' + eventId + ' (' + record.type + '): ' + r.error });
  return { applied: !r.error, error: r.error || null };
}

function applyEvent(db, ev, nowMs = Date.now()) {
  const f = fin(db);
  // Payout confirmations (withdrawals): only a verified provider event completes or fails one.
  if (ev.type === 'payout.paid' || ev.type === 'payout.failed') {
    // Every detail must match what TokenBlox sent: the provider, the withdrawal, the provider's
    // payout reference, the destination, the currency and the exact amount paid out. A forged,
    // replayed (event ids are unique) or mismatched confirmation never completes a payout.
    const w = (f.withdrawals || []).find((x) => x.id === ev.orderId);
    if (!w) return { error: 'unknown withdrawal' };
    const cash = require('./cash');
    const po = cash.PAYOUTS[w.payoutProvider || ''];
    if (!po || po.webhookProvider !== ev.provider) return { error: 'payout confirmation from the wrong provider' };
    if (!w.payoutRef || ev.txnId !== w.payoutRef) return { error: 'payout reference does not match' };
    if ((ev.destinationId || null) !== (w.destinationId || null)) return { error: 'payout destination does not match' };
    if (ev.currency !== 'USD') return { error: 'payout currency does not match' };
    if (Number(ev.amountCents) !== Number(w.payoutCents ?? w.amountCents)) return { error: 'payout amount does not match' };
    return cash.applyPayoutResult(db, w, ev.type === 'payout.paid' ? 'paid' : 'failed', 'webhook ' + ev.eventId, { actualFeeCents: ev.feeCents });
  }
  const order = f.orders.find((o) => o.id === ev.orderId);
  if (!order) return { error: 'unknown order' };
  if (order.provider !== ev.provider) return { error: 'order belongs to another provider' };
  if (ev.txnId) {
    const other = f.orders.find((o) => o.providerTxnId === ev.txnId && o.id !== order.id);
    if (other) return { error: 'transaction id already used by order ' + other.id };
    if (order.providerTxnId && order.providerTxnId !== ev.txnId) return { error: 'transaction id does not match the order' };
  }
  const moveTo = { captured: 'captured', settled: 'settled', refunded: 'refunded', dispute_opened: 'disputed', dispute_won: 'dispute_won', chargeback: 'charged_back', failed: 'failed' }[ev.type];
  if (!moveTo) return { error: 'unknown event type' };
  if (order.status === moveTo) return { ok: true, noop: true };
  if (!canMove(order, moveTo)) return { error: 'order is ' + order.status + ', cannot become ' + moveTo };
  // A transaction that already failed for this order never pays it later; another one can.
  if (ev.type === 'captured' && ev.txnId && (order.failedTxnIds || []).includes(String(ev.txnId))) return { error: 'that transaction already failed for this order' };
  if (ev.type === 'failed' && ev.txnId) order.failedTxnIds = [...(order.failedTxnIds || []), String(ev.txnId)].slice(-20);
  if (['captured', 'refunded', 'chargeback', 'settled'].includes(ev.type) && (ev.amountCents !== totalOf(order) || ev.currency !== order.currency)) return { error: 'amount or currency does not match the order' };
  // A processing fee is below the price; a chargeback fee can be higher than a small purchase.
  const feeCap = ev.type === 'chargeback' ? 10000 : totalOf(order) - 1;
  const fee = Number.isSafeInteger(ev.feeCents) && ev.feeCents >= 0 && ev.feeCents <= feeCap ? ev.feeCents : 0;
  const prov = 'provider:' + order.provider;
  const backing = order.kind === 'giftcard' ? 'giftcard:' + order.id + ':backing' : 'player:' + order.userId + ':token_backing';

  if (ev.type === 'captured') {
    order.providerTxnId = ev.txnId || null;
    // Owner decision: no waiting period. The provider's money is still clearing (never counted
    // as settled cash), so the Tokens are usable at once only when TokenBlox's own available
    // money already covers them with the reserve. Otherwise they wait until the payment settles.
    if (order.kind === 'tokens' || order.kind === 'giftcard') order.instant = !require('./economy').fundingProblem(db, order.priceCents);
    // Everything the payer paid is accounted for: the Token backing (or gift card, product,
    // owner capital), the tax owed to the authority and the fee surcharge, each on its own line.
    let saleId = null;
    const target = order.kind === 'capital' ? 'equity:owner_capital' : order.kind === 'product' ? 'deferred:sale:' + (saleId = id('sho')) : backing;
    // Tokens and gift cards: $1 per Token backs the player's Tokens; anything above is margin.
    const backed = backingCents(db, order), markup = order.priceCents - backed;
    const lines = [{ account: prov + ':clearing', currency: 'USD', amount: totalOf(order) }, { account: target, currency: 'USD', amount: -backed }];
    if (markup) lines.push({ account: 'revenue:token_markup', currency: 'USD', amount: -markup });
    order.backingCents = backed; order.markupCents = markup;
    if (order.taxCents) lines.push({ account: 'tax:payable:' + (order.taxCountry || 'XX'), currency: 'USD', amount: -order.taxCents });
    if (order.surchargeCents) lines.push({ account: 'revenue:purchase_fees', currency: 'USD', amount: -order.surchargeCents });
    journal.post(db, { kind: 'payment_captured', idemKey: 'order:' + order.id + ':captured', refs: { orderId: order.id, provider: order.provider, txnId: ev.txnId }, lines });
    if (order.kind === 'tokens') creditOrder(db, order, order.userId, order.instant ? 'funded' : 'funded_pending');
    else if (order.kind === 'giftcard') createPaidCard(db, order);
    else if (order.kind === 'capital') { fin(db).fundingSources.push({ id: id('fsrc'), orderId: order.id, label: 'Owner deposit ' + order.id, amountCents: order.priceCents, verifiedAt: now() }); audit(db, { actorUserId: order.userId, action: 'business_capital_received', targetType: 'order', targetId: order.id, after: { amountCents: order.priceCents } }); }
    else fulfilProduct(db, order, saleId, nowMs);
  } else if (ev.type === 'settled') {
    // The settlement's fee is the order's whole fee. A part already booked out of clearing
    // (Plisio booked its commission when the payment was credited) is not booked twice.
    const booked = Number(order.feeBookedCents || 0), extra = Math.min(Math.max(0, fee - booked), Math.max(0, totalOf(order) - booked));
    const lines = [{ account: prov + ':settled', currency: 'USD', amount: totalOf(order) - booked - extra }, { account: prov + ':clearing', currency: 'USD', amount: -(totalOf(order) - booked) }];
    if (extra) lines.push({ account: 'expense:provider_fees', currency: 'USD', amount: extra });
    journal.post(db, { kind: 'payment_settled', idemKey: 'order:' + order.id + ':settled', refs: { orderId: order.id }, lines: lines.filter((l) => l.amount) });
    order.settledAt = new Date(nowMs).toISOString();
    order.feeCents = booked + extra;
    require('./economy').recordOrderMargin(db, order, { settlementCents: totalOf(order) - booked - extra - Number(order.taxCents || 0), source: 'settled' });
  } else if (ev.type === 'dispute_opened') {
    order.statusBeforeDispute = order.status;
    hold(db, order.userId, 'Payment dispute on order ' + order.id, order.id, 'dispute');
    if (order.creditedUserId && order.creditedUserId !== order.userId) hold(db, order.creditedUserId, 'Payment dispute on a gift card you redeemed (' + order.id + ')', order.id, 'dispute');
    flag(db, order.userId, 'payment_dispute', 'Dispute opened on order ' + order.id);
  } else if (ev.type === 'dispute_won') {
    // Recorded so a payout reconciliation can still settle an order whose payout period was
    // already reconciled while it was disputed.
    order.disputeWonAt = new Date(nowMs).toISOString();
    releaseHolds(db, order.id, nowMs);
    setStatus(order, order.statusBeforeDispute && order.statusBeforeDispute !== 'disputed' ? order.statusBeforeDispute : 'settled', nowMs);
    return { ok: true };
  } else if (ev.type === 'refunded' || ev.type === 'chargeback') {
    reverseOrder(db, order, ev.type === 'chargeback' ? 'Chargeback' : 'Refund', fee, nowMs);
  }
  setStatus(order, moveTo, nowMs);
  return { ok: true };
}
function setStatus(order, status, nowMs) { order.status = status; order.history = [...(order.history || []), { status, at: new Date(nowMs).toISOString() }]; }

// Tokens for an order: funded_pending (or funded once cleared) for the buyer or redeemer, plus
// any bonus that TokenBlox can back from available business funds. Each can only happen once
// (idempotency keys).
function creditOrder(db, order, userId, pool) {
  const finance = require('./finance');
  const tx = finance.credit(db, { userId, amountCents: order.tokens, type: 'payment_credit', pool, fundingRef: 'order:' + order.id, idemKey: 'order:' + order.id + ':credit', note: 'Token purchase (' + money(order.tokens) + ' for $' + (order.priceCents / 100).toFixed(2) + ')' });
  if (order.bonusTokens > 0) giveBonus(db, order, userId);
  order.creditedUserId = userId;
  order.creditTransactionId = tx.id;
  notify(db, userId, 'wallet', 'Tokens added', money(order.tokens) + (pool === 'funded' ? ' were added and are ready to use.' : ' were added as Pending: they are backed, but not usable until the payment is final.'), '/wallet');
  return tx;
}
function giveBonus(db, order, userId) {
  const economy = require('./economy');
  const held = economy.reserve(db, { key: 'bonus:' + order.id, amountCents: require('./finance').backingOf(db, order.bonusTokens), from: 'business', reason: 'Purchase bonus for ' + order.id });
  if (held.error) { order.bonusSkipped = 'Not enough available business funds to back the bonus.'; return null; }
  const paid = economy.payFromReserve(db, 'bonus:' + order.id, { userId, amountCents: order.bonusTokens, type: 'purchase_bonus', fundingRef: 'bonus:' + order.id, idemKey: 'order:' + order.id + ':bonus', note: 'Purchase bonus (backed by TokenBlox)' });
  order.bonusGiven = paid.ok ? order.bonusTokens : 0;
  return paid.transaction || null;
}

// A product paid directly with money: delivered at once, earned at once (shop items) or over
// the service period (VIP). The money waits in deferred:sale:<id> until it is earned. No Tokens
// are issued in between.
function fulfilProduct(db, order, saleId, nowMs) {
  const shop = require('./shop'), economy = require('./economy');
  const user = (db.users || []).find((u) => u.id === order.userId);
  const prod = product(db, order.sku) || { name: order.productName, category: order.sku === 'vip' ? 'vip' : 'shop', deferDays: 0 };
  const sale = { id: saleId, userId: order.userId, recipientId: order.userId, sku: order.sku, name: prod.name, category: prod.category, priceCents: order.priceCents, payWith: 'provider', providerOrderId: order.id, requestKey: 'order:' + order.id, status: 'pending', paidBackedCents: 0, paidLegacyCents: 0, paidCashCents: 0, paidProviderCents: order.priceCents, recognizedCents: 0, deferDays: prod.deferDays || 0, createdAt: new Date(nowMs).toISOString() };
  economy.sales(db).push(sale);
  order.saleId = sale.id;
  try {
    if (!user) throw new Error('player not found');
    // VIP bought on top of VIP that has not ended pays for the days after it, so it is earned then.
    const earnFromMs = order.sku === 'vip' ? Math.max(nowMs, Date.parse(user.vipUntil || 0) || 0) : nowMs;
    shop.deliverSku(db, user, order.sku);
    sale.status = 'delivered'; sale.deliveredAt = new Date(nowMs).toISOString();
    if (sale.deferDays) { sale.earnFrom = new Date(earnFromMs).toISOString(); sale.earnUntil = new Date(earnFromMs + sale.deferDays * 86400000).toISOString(); }
    else economy.recognizeSale(db, sale, order.priceCents);
    notify(db, order.userId, 'shop', 'Purchase delivered', prod.name + ' is on your account.', '/shop');
  } catch (e) {
    // Not delivered: the money stays unearned (deferred) and the order is flagged for a refund.
    sale.status = 'pending_fulfilment'; sale.failReason = String(e.message || e).slice(0, 200);
    flag(db, order.userId, 'fulfilment_failed', 'Order ' + order.id + ' paid but not delivered: ' + sale.failReason);
  }
}

function createPaidCard(db, order) {
  const giftcards = require('./giftcards');
  const code = giftcards.generateSecureCode();
  const card = { id: id('gft'), paid: true, orderId: order.id, codeHash: giftcards.hashCode(code), codeEnc: giftcards.encryptCode(code), last4: code.slice(-4), amountCents: order.tokens, maxRedemptions: 1, redemptions: [], label: 'Paid gift card', batchId: null, expiresAt: null, disabledAt: null, createdByUserId: null, buyerUserId: order.userId, createdAt: now() };
  db.giftCards = Array.isArray(db.giftCards) ? db.giftCards : [];
  db.giftCards.push(card);
  order.giftCardId = card.id;
  notify(db, order.userId, 'wallet', 'Gift card ready', 'Your ' + money(order.tokens) + ' gift card is ready. Open the order to see the code.', '/wallet/orders/' + order.id);
  return card;
}

// Refund or chargeback: the order's Tokens come back out of the wallet that got them, as far as
// they are still there; the rest is an exposure, and the account goes on hold. Tokens the owner
// already took back for this order with a linked correction (lib/adjustments.js) are not taken
// again: their backing comes back from revenue:corrections, and what the correction recorded as
// owed becomes part of the exposure instead. An unredeemed
// paid gift card is disabled; a product is taken back. Only the Tokens actually taken back
// release their backing; the part already spent was earned or staked, so it becomes a
// chargeback loss (never a negative liability). Tax collected and the surcharge go back too.
function reverseOrder(db, order, label, fee, nowMs) {
  const finance = require('./finance');
  const f = fin(db);
  let shortfall = 0, bonusTaken = 0;
  const source = order.settledAt ? 'settled' : 'clearing';
  // Before settlement, clearing holds the order total less any provider fee already booked out of
  // it (Plisio did): the payer gets the whole total back, so the fee part leaves the provider's settled
  // money and clearing ends at zero for this order (policy review, October 2026).
  const feeOut = source === 'clearing' ? Math.min(totalOf(order), Math.max(0, Number(order.feeBookedCents || 0))) : 0;
  const lines = [{ account: 'provider:' + order.provider + ':' + source, currency: 'USD', amount: -(totalOf(order) - feeOut) }];
  if (feeOut) lines.push({ account: 'provider:' + order.provider + ':settled', currency: 'USD', amount: -feeOut });
  if (order.taxCents) lines.push({ account: 'tax:payable:' + (order.taxCountry || 'XX'), currency: 'USD', amount: order.taxCents });
  if (order.surchargeCents) lines.push({ account: 'revenue:purchase_fees', currency: 'USD', amount: order.surchargeCents });
  if (order.kind === 'capital') {
    lines.push({ account: 'equity:owner_capital', currency: 'USD', amount: order.priceCents });
    for (const src of f.fundingSources || []) if (src.orderId === order.id) src.revokedAt = now();
  } else if (order.kind === 'product') {
    const sale = require('./economy').sales(db).find((x) => x.id === order.saleId);
    const earned = sale?.recognizedCents || 0;
    if (earned) lines.push({ account: sale.category === 'vip' ? 'revenue:vip' : 'revenue:shop', currency: 'USD', amount: earned });
    if (order.priceCents - earned) lines.push({ account: 'deferred:sale:' + order.saleId, currency: 'USD', amount: order.priceCents - earned });
    if (sale) { const user = (db.users || []).find((u) => u.id === order.userId); try { if (user && sale.status === 'delivered') require('./shop').revokeSku(db, user, sale.sku, sale); } catch {} sale.status = 'refunded'; sale.recognizedCents = 0; sale.refundedAt = now(); }
  } else if (order.kind === 'giftcard' && !order.creditedUserId) {
    const card = (db.giftCards || []).find((c) => c.id === order.giftCardId);
    if (card && !card.disabledAt) { card.disabledAt = new Date(nowMs).toISOString(); card.disabledReason = label + ' on the payment'; }
    if (card && !card.refundedAt) card.refundedAt = new Date(nowMs).toISOString();
    // Extra value the owner added is never paid now: its business money is released.
    if (card) require('./economy').release(db, 'giftcard:' + card.id, { reason: label + ' on the payment of a paid gift card' });
    lines.push({ account: 'giftcard:' + order.id + ':backing', currency: 'USD', amount: backingCents(db, order) });
  } else if (order.creditedUserId) {
    const uid = order.creditedUserId;
    const have = finance.poolBalances(db, uid);
    const corr = require('./adjustments').orderCorrections(db, order);
    const corrected = Math.min(order.tokens, corr.applied);
    const due = order.tokens - corrected;
    // The order's own Tokens first: funded once it was instant, cleared or redeemed as funded,
    // otherwise still clearing. Then only Tokens that are final (funded). Clearing Tokens that
    // another purchase still clearing is owed are never taken (owner decision, October 2026:
    // that payment can itself still be reversed); what is missing becomes an exposure, collected
    // when those purchases clear (collectFromCleared) or by the owner (recoverExposure).
    const ownFunded = creditedAsFunded(db, order);
    const avail = { funded: Math.max(0, have.funded), funded_pending: Math.max(0, have.funded_pending - owedClearing(db, order)) };
    const [first, second] = ownFunded ? ['funded', 'funded_pending'] : ['funded_pending', 'funded'];
    const fromFirst = Math.min(due, avail[first]);
    const fromSecond = Math.min(due - fromFirst, avail[second]);
    const fromPending = ownFunded ? fromSecond : fromFirst, fromFunded = ownFunded ? fromFirst : fromSecond;
    const groupId = id('grp');
    if (fromPending) appendLedger(db, { userId: uid, amountCents: -fromPending, type: 'payment_reversal', pool: 'funded_pending', groupId, idemKey: 'order:' + order.id + ':reverse:pending', note: label + ' of order ' + order.id });
    if (fromFunded) appendLedger(db, { userId: uid, amountCents: -fromFunded, type: 'payment_reversal', pool: 'funded', groupId, idemKey: 'order:' + order.id + ':reverse:funded', note: label + ' of order ' + order.id });
    shortfall = due - fromPending - fromFunded;
    // A bonus TokenBlox backed goes back too, as far as it is still there.
    if (order.bonusGiven > 0) {
      const after = finance.poolBalances(db, uid);
      bonusTaken = Math.min(order.bonusGiven, Math.max(0, after.funded));
      if (bonusTaken) appendLedger(db, { userId: uid, amountCents: -bonusTaken, type: 'payment_reversal', pool: 'funded', groupId, idemKey: 'order:' + order.id + ':reverse:bonus', note: label + ': purchase bonus' });
    }
    const backed = backingCents(db, order), taken = fromPending + fromFunded;
    const released = Math.floor(backed * taken / order.tokens);
    const fromCorrections = Math.floor(backed * (taken + corrected) / order.tokens) - released;
    if (released) lines.push({ account: 'player:' + uid + ':token_backing', currency: 'USD', amount: released });
    if (fromCorrections) lines.push({ account: 'revenue:corrections', currency: 'USD', amount: fromCorrections });
    if (backed - released - fromCorrections) lines.push({ account: 'expense:chargeback_losses', currency: 'USD', amount: backed - released - fromCorrections });
    order.correctedTokens = corrected;
    // What the corrections recorded as owed is now part of this order's exposure (or was taken
    // back just now), so it is never counted twice.
    for (const rc of fin(db).receivables || []) if (rc.orderId === order.id && !rc.settledAt) { rc.settledAt = now(); rc.settledBy = label === 'Chargeback' ? 'chargeback' : 'refund'; }
    if (bonusTaken) lines.push({ account: 'player:' + uid + ':token_backing', currency: 'USD', amount: finance.backingOf(db, bonusTaken) }, { account: 'expense:purchase_bonus', currency: 'USD', amount: -finance.backingOf(db, bonusTaken) });
    hold(db, uid, label + ' on order ' + order.id, order.id, label === 'Chargeback' ? 'chargeback' : 'refund');
  }
  // The margin earned on the purchase goes back with the money.
  if ((order.kind === 'tokens' || order.kind === 'giftcard') && markupCents(db, order) > 0) lines.push({ account: 'revenue:token_markup', currency: 'USD', amount: markupCents(db, order) });
  if (label === 'Chargeback' && fee) lines.push({ account: 'expense:chargebacks', currency: 'USD', amount: fee }, { account: 'provider:' + order.provider + ':' + source, currency: 'USD', amount: -fee });
  journal.post(db, { kind: label === 'Chargeback' ? 'payment_chargeback' : 'payment_refunded', idemKey: 'order:' + order.id + ':reversed', refs: { orderId: order.id }, lines });
  if (shortfall > 0) {
    const exposure = { id: id('exp'), userId: order.creditedUserId, orderId: order.id, tokens: shortfall, usdCents: backingCents(db, order) - Math.floor(backingCents(db, order) * (order.tokens - shortfall) / order.tokens), reason: label + ' after the Tokens were spent', createdAt: new Date(nowMs).toISOString(), resolvedAt: null, autoCollect: true };
    for (const rc of fin(db).receivables || []) if (rc.orderId === order.id && rc.settledBy === (label === 'Chargeback' ? 'chargeback' : 'refund') && !rc.exposureId) rc.exposureId = exposure.id;
    f.exposures.push(exposure);
    flag(db, order.creditedUserId, 'chargeback_exposure', label + ' of ' + order.id + ' with ' + money(shortfall) + ' already spent');
  }
  if (label === 'Chargeback') flag(db, order.userId, 'chargeback', 'Chargeback on order ' + order.id);
  audit(db, { action: label === 'Chargeback' ? 'payment_charged_back' : 'payment_refunded', targetType: 'order', targetId: order.id, after: { shortfallTokens: shortfall, correctedTokens: order.correctedTokens || 0, creditedUserId: order.creditedUserId || null, kind: order.kind } });
}

// Did this order put its Tokens in the clearing pool (funded_pending)?
function creditedAsClearing(db, order) {
  const ref = 'order:' + order.id;
  return (db.ledger || []).some((e) => e.fundingRef === ref && e.userId === order.creditedUserId && e.pool === 'funded_pending' && Number(e.amountCents) > 0);
}
// Did this order give the player funded Tokens (bought instant, cleared, or a card redeemed
// after its payment settled)?
function creditedAsFunded(db, order) {
  const ref = 'order:' + order.id;
  return (db.ledger || []).some((e) => e.fundingRef === ref && e.userId === order.creditedUserId && e.pool === 'funded' && Number(e.amountCents) > 0);
}
// Clearing Tokens the player's other purchases are still owed (paid, not yet cleared).
const STILL_CLEARING = ['captured', 'settled', 'disputed', 'dispute_won'];
function stillClearing(db, o) {
  if (o.instant || !STILL_CLEARING.includes(o.status)) return false;
  if (o.status === 'disputed' && o.statusBeforeDispute === 'cleared') return false;
  return creditedAsClearing(db, o) && !creditedAsFunded(db, o);
}
function owedClearing(db, order) {
  return (db.finance?.orders || []).filter((o) => o !== order && o.creditedUserId === order.creditedUserId && stillClearing(db, o))
    .reduce((sum, o) => sum + uncorrected(db, o), 0);
}
// Tokens of an order that the owner's linked corrections have not taken from the wallet.
function uncorrected(db, o) { return Math.max(0, (Number(o.tokens) || 0) - require('./adjustments').orderCorrections(db, o).applied); }
// Clearing Tokens that came back to a player (an owner correction undone) after the purchase
// they belonged to had already cleared: whatever no purchase still clearing needs moves to the
// usable pool, as the clearing job would have done. Never more than `maxCents`. Only for a
// correction that named its purchase: the moved Tokens keep that order as their funding source.
function clearReturned(db, userId, maxCents, { orderId = null, idemBase }) {
  if (!orderId) return 0;
  const have = require('./finance').poolBalances(db, userId);
  const needed = (db.finance?.orders || []).filter((o) => o.creditedUserId === userId && stillClearing(db, o)).reduce((s, o) => s + uncorrected(db, o), 0);
  const move = Math.min(maxCents, Math.max(0, have.funded_pending - needed));
  if (move <= 0) return 0;
  const groupId = id('grp');
  appendLedger(db, { userId, amountCents: -move, type: 'payment_cleared', pool: 'funded_pending', groupId, idemKey: idemBase + ':out', note: 'Payment cleared' });
  appendLedger(db, { userId, amountCents: move, type: 'payment_cleared', pool: 'funded', groupId, ...(orderId ? { fundingRef: 'order:' + orderId } : {}), idemKey: idemBase + ':in', note: 'Payment cleared' });
  const order = (db.finance?.orders || []).find((o) => o.id === orderId);
  if (order && order.creditedUserId === userId) collectFromCleared(db, order, move, Date.now(), 'returned:' + idemBase);
  return move;
}
// Server tick: settled orders past the clearing window (and not disputed) become fully usable.
function clearDue(db, nowMs = Date.now()) {
  const f = db.finance;
  if (!f || !Array.isArray(f.orders)) return false;
  const days = Number(require('./financeAdmin').settings(db).clearingDays || 0);
  let changed = false;
  for (const order of f.orders) {
    if (!['settled', 'dispute_won'].includes(order.status) || !order.settledAt) continue;
    if (Date.parse(order.settledAt) + days * 86400000 > nowMs) continue;
    // A paid gift card redeemed after its payment settled was credited as funded straight away:
    // there is nothing of this order left to clear, and the redeemer's clearing Tokens belong to
    // another purchase that has not settled.
    if (order.creditedUserId && !order.instant && creditedAsClearing(db, order)) {
      const have = require('./finance').poolBalances(db, order.creditedUserId);
      // When this order's own clearing Tokens already left the pool (an owner correction, a
      // refund), what is left belongs to the player's later purchases that have not settled.
      const move = Math.min(uncorrected(db, order), Math.max(0, have.funded_pending - owedClearing(db, order)));
      if (move > 0) {
        const groupId = id('grp');
        appendLedger(db, { userId: order.creditedUserId, amountCents: -move, type: 'payment_cleared', pool: 'funded_pending', groupId, idemKey: 'order:' + order.id + ':clear:out', note: 'Payment cleared' });
        appendLedger(db, { userId: order.creditedUserId, amountCents: move, type: 'payment_cleared', pool: 'funded', groupId, fundingRef: 'order:' + order.id, idemKey: 'order:' + order.id + ':clear:in', note: 'Payment cleared' });
        collectFromCleared(db, order, move, nowMs);
      }
    }
    setStatus(order, 'cleared', nowMs);
    changed = true;
  }
  return changed;
}

// ---------------- holds and risk flags ----------------
// A payment hold stops purchases, gift card redemption, tips, cash matches and withdrawals.
// kind: 'dispute' or 'refund' (lifted on its own once nothing is owed for the order, see
// liftSettledHolds), 'chargeback' or 'review' (a payment the owner must check): only the
// owner lifts those (owner decision, October 2026: a chargeback is a fraud signal).
// `reason` is the staff record (Admin → Finance); `customerText`, when given, is what the player is
// told instead (a check that must not reveal how it was found).
function hold(db, userId, reason, orderId = null, kind = null, customerText = null) {
  if (!userId) return null;
  const h = { id: id('hold'), userId, reason, orderId, kind, createdAt: now(), releasedAt: null };
  if (customerText) h.customerText = customerText;
  fin(db).holds.push(h);
  notify(db, userId, 'security', 'Payment hold', 'Some payment features on your account are on hold: ' + (customerText || reason) + '. Support can explain.', '/support');
  return h;
}
// Holds written before holds had a kind are recognised by their reason.
function holdKind(h) {
  if (h.kind) return h.kind;
  const r = String(h.reason || '');
  return /^Payment dispute on /.test(r) ? 'dispute' : /^Refund on order /.test(r) ? 'refund' : /^Chargeback on order /.test(r) ? 'chargeback' : null;
}
const AUTO_LIFT_KINDS = ['dispute', 'refund'];
// Tokens of an exposure not recovered yet.
function exposureOpenTokens(x) { return x.resolvedAt ? 0 : Math.max(0, Number(x.tokens || 0) - Number(x.recoveredTokens || 0)); }
// What a payment hold still protects: an open dispute on its order, and Tokens from that order
// the player spent and has not paid back (open exposures).
function holdStatus(db, h) {
  const f = fin(db);
  const kind = holdKind(h);
  const order = h.orderId ? f.orders.find((o) => o.id === h.orderId) || null : null;
  const exposures = order ? f.exposures.filter((x) => x.orderId === order.id && x.userId === h.userId && exposureOpenTokens(x) > 0) : [];
  const owedTokens = exposures.reduce((s, x) => s + exposureOpenTokens(x), 0);
  const disputeOpen = order?.status === 'disputed';
  const autoLift = AUTO_LIFT_KINDS.includes(kind) && !!order;
  return { kind, order, exposures, owedTokens, disputeOpen, autoLift, settled: autoLift && !disputeOpen && owedTokens === 0 };
}
function endHold(db, h, { by, reason, nowMs = Date.now() }) {
  h.releasedAt = new Date(nowMs).toISOString();
  h.releasedBy = by;
  h.releaseReason = String(reason || '').slice(0, 300);
}
// Tells each player whose holds ended which payment features are open again.
function notifyLifted(db, lifted) {
  for (const uid of new Set(lifted.map((h) => h.userId))) {
    const still = onHold(db, uid);
    notify(db, uid, 'security', 'Payment hold lifted', still
      ? 'A payment hold on your account has ended. Another payment hold is still in place; Support can explain.'
      : 'The payment hold on your account has ended. Withdrawals, purchases, tips and cash matches are open again.', still ? '/support' : '/wallet');
  }
}
// A won dispute ends the dispute holds of its order (other holds on the order stay).
function releaseHolds(db, orderId, nowMs = Date.now()) {
  const lifted = [];
  for (const h of fin(db).holds) {
    if (h.orderId !== orderId || h.releasedAt || holdKind(h) !== 'dispute') continue;
    endHold(db, h, { by: 'dispute_won', reason: 'The payment dispute was decided in TokenBlox\'s favour.', nowMs });
    audit(db, { action: 'payment_hold_lifted', targetType: 'user', targetId: h.userId, after: { holdId: h.id, orderId, kind: 'dispute', automatic: true, why: 'dispute_won' } });
    lifted.push(h);
  }
  notifyLifted(db, lifted);
  return lifted.length;
}
// Server tick (and right after an exposure is recovered): a hold set because of a refund or a
// dispute ends on its own once the player owes nothing for its order (no open exposure) and no
// dispute on it is open. Holds that still protect money owed stay; chargeback holds never end on
// their own.
function liftSettledHolds(db, nowMs = Date.now()) {
  const f = db.finance;
  if (!f || !Array.isArray(f.holds) || !f.holds.some((h) => !h.releasedAt)) return false;
  const lifted = [];
  for (const h of f.holds) {
    if (h.releasedAt) continue;
    const st = holdStatus(db, h);
    if (!st.settled) continue;
    endHold(db, h, { by: 'auto', reason: 'Nothing is owed for order ' + h.orderId + ' and no dispute is open.', nowMs });
    audit(db, { action: 'payment_hold_lifted', targetType: 'user', targetId: h.userId, after: { holdId: h.id, orderId: h.orderId, kind: st.kind, automatic: true, orderStatus: st.order.status } });
    lifted.push(h);
  }
  notifyLifted(db, lifted);
  return lifted.length > 0;
}
// The owner lifts a payment hold by hand, with a reason (owner decision, October 2026: only the
// owner). This is the only way to end a chargeback or review hold, or a hold that still protects
// money owed or an open dispute. Audited, with a security event.
function liftHold(db, actor, holdId, reason, { ip = null } = {}) {
  const roles = require('./roles');
  if (!actor || !roles.isOwner(actor)) return { error: 'Only the owner can lift payment holds.' };
  const h = fin(db).holds.find((x) => x.id === holdId);
  if (!h || h.releasedAt) return { error: 'That payment hold is not active.' };
  const why = String(reason || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (why.length < 10) return { error: 'Write why you are lifting this hold (at least 10 characters).' };
  const st = holdStatus(db, h);
  const target = (db.users || []).find((u) => u.id === h.userId);
  endHold(db, h, { by: actor.id, reason: why });
  h.liftedWhileOwed = st.owedTokens > 0 || st.disputeOpen ? { owedTokens: st.owedTokens, disputeOpen: st.disputeOpen } : null;
  // Lifted while Tokens were owed: staff settled it another way, so a later clearing never takes
  // those Tokens automatically (the owner can still recover them by hand).
  if (st.owedTokens > 0) for (const x of st.exposures) if (x.autoCollect) { x.autoCollect = false; x.autoCollectStoppedBy = { userId: actor.id, at: now(), holdId: h.id }; }
  audit(db, { actorUserId: actor.id, action: 'payment_hold_lifted', targetType: 'user', targetId: h.userId, reason: why, after: { holdId: h.id, orderId: h.orderId, kind: st.kind, automatic: false, owedTokens: st.owedTokens, disputeOpen: st.disputeOpen } });
  const owed = st.owedTokens > 0 ? ' with ' + money(st.owedTokens) + ' still owed' : st.disputeOpen ? ' while a dispute is still open' : '';
  require('./security').logEvent(db, { type: 'payment_hold_lifted', severity: owed ? 'high' : 'medium', userId: h.userId, ip, detail: '@' + actor.username + ' lifted the payment hold on @' + (target?.username || h.userId) + (h.orderId ? ' (order ' + h.orderId + ')' : '') + owed + ': ' + why });
  notifyLifted(db, [h]);
  return { ok: true, hold: h };
}
// The owner takes back Tokens the player holds now (backed, cleared) for an open exposure: the
// Tokens they spent before a refund or chargeback. Never below zero; what is recovered reduces
// the chargeback loss. When nothing is left owed, the order's holds end on their own.
// When a purchase clears, its Tokens become final: what the player still owes for an earlier
// refund or chargeback (open exposures, oldest first) is taken from them, up to what cleared.
// These are the Tokens a refund was not allowed to take while they could still be reversed.
// Only exposures made under this rule (autoCollect) are collected; one whose hold staff lifted
// while Tokens were still owed (paid back another way) never is.
function collectFromCleared(db, order, maxTokens, nowMs = Date.now(), tag = 'cleared:' + order.id) {
  const uid = order.creditedUserId;
  let left = maxTokens, took = 0;
  for (const x of fin(db).exposures.filter((e) => e.userId === uid && e.autoCollect === true && exposureOpenTokens(e) > 0).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))) {
    if (left <= 0) break;
    const r = collectExposure(db, x, left, { key: 'exposure:' + x.id + ':' + tag, reason: 'Order ' + order.id + ' cleared', note: 'Tokens spent before the payment of order ' + x.orderId + ' was reversed (taken from order ' + order.id + ' when it cleared)' });
    left -= r.tokens; took += r.tokens;
  }
  if (took) liftSettledHolds(db, nowMs);
  return took;
}
// Takes up to maxTokens of the player's funded Tokens toward exposure x, with the matching
// backing (journal), once per key.
function collectExposure(db, x, maxTokens, { key, reason, note, actorUserId = null }) {
  const finance = require('./finance');
  const open = exposureOpenTokens(x);
  const backingHeld = -journal.balance(db, 'player:' + x.userId + ':token_backing');
  const take = Math.min(open, maxTokens, Math.max(0, finance.poolBalances(db, x.userId).funded));
  const usdLeft = Math.max(0, Number(x.usdCents || 0) - Number(x.recoveredUsdCents || 0));
  const usd = Math.min(finance.backingOf(db, take), usdLeft, Math.max(0, backingHeld));
  if (take <= 0 || usd <= 0) return { tokens: 0, usdCents: 0 };
  appendLedger(db, { userId: x.userId, amountCents: -take, type: 'exposure_recovery', pool: 'funded', idemKey: key, ...(actorUserId ? { actorUserId } : {}), note });
  journal.post(db, { kind: 'exposure_recovered', idemKey: key, refs: { exposureId: x.id, orderId: x.orderId }, lines: [{ account: 'player:' + x.userId + ':token_backing', currency: 'USD', amount: usd }, { account: 'expense:chargeback_losses', currency: 'USD', amount: -usd }] });
  x.recoveredTokens = Number(x.recoveredTokens || 0) + take;
  x.recoveredUsdCents = Number(x.recoveredUsdCents || 0) + usd;
  x.recoveries = [...(x.recoveries || []), { at: now(), tokens: take, usdCents: usd, byUserId: actorUserId, automatic: !actorUserId, reason: String(reason).slice(0, 300) }];
  if (exposureOpenTokens(x) <= 0) { x.resolvedAt = now(); x.resolution = 'recovered'; }
  audit(db, { ...(actorUserId ? { actorUserId } : {}), action: 'payment_exposure_recovered', targetType: 'user', targetId: x.userId, reason, after: { exposureId: x.id, orderId: x.orderId, tokens: take, usdCents: usd, stillOwedTokens: exposureOpenTokens(x), automatic: !actorUserId } });
  notify(db, x.userId, 'wallet', 'Tokens taken back', 'TokenBlox took back ' + money(take) + ' for Tokens you spent before the payment of order ' + x.orderId + ' was reversed. ' + (x.resolvedAt ? 'Nothing more is owed for it.' : money(exposureOpenTokens(x)) + ' still owed.'), '/wallet');
  return { tokens: take, usdCents: usd };
}
function recoverExposure(db, actor, exposureId, reason) {
  if (!actor || !require('./roles').isOwner(actor)) return { error: 'Only the owner can recover an exposure.' };
  const f = fin(db);
  const x = f.exposures.find((e) => e.id === exposureId);
  if (!x || exposureOpenTokens(x) <= 0) return { error: 'That exposure is not open.' };
  const why = String(reason || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  if (why.length < 10) return { error: 'Write why the Tokens are taken back (at least 10 characters).' };
  if (!(db.users || []).some((u) => u.id === x.userId)) return { error: 'Player not found.' };
  const n = (x.recoveries || []).length + 1;
  const r = collectExposure(db, x, Infinity, { key: 'exposure:' + x.id + ':recover:' + n, reason: why, note: 'Tokens spent before the payment of order ' + x.orderId + ' was reversed', actorUserId: actor.id });
  if (r.tokens <= 0) return { error: 'The player has no cleared backed Tokens to take back right now.' };
  liftSettledHolds(db);
  return { ok: true, exposure: x, tokens: r.tokens, usdCents: r.usdCents };
}
function onHold(db, userId) { return fin(db).holds.some((h) => h.userId === userId && !h.releasedAt); }
function flag(db, userId, type, detail) {
  if (!userId) return;
  const f = fin(db);
  f.riskFlags = Array.isArray(f.riskFlags) ? f.riskFlags : [];
  f.riskFlags.push({ id: id('risk'), userId, type, detail, createdAt: now() });
  require('./security').logEvent(db, { type: 'finance_' + type, severity: 'high', userId, detail });
}

// ---------------- reconciliation (integrity check) ----------------
// Every paid credit points at a real captured order, each order credits at most once and never
// more than it paid for, and the journal is sealed and balanced.
function integrityIssues(db) {
  const issues = [...journal.verify(db)];
  const f = db.finance || {};
  const orders = new Map((f.orders || []).map((o) => [o.id, o]));
  const credited = new Map();
  for (const e of db.ledger || []) {
    const ref = String(e.fundingRef || '');
    if (!ref.startsWith('order:') || Number(e.amountCents) <= 0 || e.type !== 'payment_credit') continue;
    const o = orders.get(ref.slice(6));
    if (!o || ['created', 'failed', 'cancelled'].includes(o.status)) issues.push({ key: 'credit_without_payment:' + e.id, severity: 'critical', text: 'Transaction ' + e.id + ' added purchased Tokens without a captured payment.' });
    credited.set(ref, (credited.get(ref) || 0) + Number(e.amountCents));
  }
  // Funded grants must point at a grant that really ran from a verified funding source.
  const grants = new Map(((f.grants) || []).map((g) => [g.id, g]));
  for (const e of db.ledger || []) {
    const ref = String(e.fundingRef || '');
    if (!ref.startsWith('grant:') || Number(e.amountCents) <= 0) continue;
    const g = grants.get(ref.slice(6).split('|')[0]);
    const backedByBusiness = g && g.fundingSourceId === 'business' && (f.reservations || []).some((r) => r.key === 'grant:' + g.id);
    if (!g || !(backedByBusiness || (f.fundingSources || []).some((x) => x.id === g.fundingSourceId && x.verifiedAt))) issues.push({ key: 'grant_without_funding:' + e.id, severity: 'critical', text: 'Transaction ' + e.id + ' added paid Tokens from a grant without verified funding.' });
  }
  for (const [ref, total] of credited) { const o = orders.get(ref.slice(6)); if (o && total > o.tokens) issues.push({ key: 'order_overcredited:' + o.id, severity: 'critical', text: 'Order ' + o.id + ' credited ' + money(total) + ' for ' + money(o.tokens) + '.' }); }
  return issues;
}

// Payment providers that were removed. Their earlier orders stay readable and are never changed.
const RETIRED = { xsolla: 'Xsolla card checkout', paydo: 'PayDo card checkout', plisio: 'Plisio crypto checkout' };
// What a player is told about an unpaid order made with a removed provider. Whether it charged
// them can no longer be checked here, so it never says they were not charged, and the order keeps
// its status (it is never marked paid, failed or refunded for this).
function discontinued(order) {
  return (RETIRED[order.provider] || 'This payment method') + ' has been discontinued, so this order can no longer be paid or completed here. If you believe you were charged for it, contact Support with order ' + order.id + ' and we will check it. To buy Tokens, start a new purchase from the wallet.';
}
function xsollaDiscontinued(orderId) { return discontinued({ id: orderId, provider: 'xsolla' }); }

module.exports = { RETIRED, discontinued, xsollaDiscontinued, checkoutOpened, reusable, abandonOrder, expireUnopened, packageFeeCents, MIN_PACKAGE_TOKENS, forSale, backingCents, markupCents, applyVerified, PROVIDERS, provider, liveProviderConfigured, payoutProviderConfigured, kycProviderConfigured, packages, validatePackage, setPackages, createOrder, receiveWebhook, applyEvent, creditOrder, clearDue, product, totalOf, hold, onHold, releaseHolds, holdKind, holdStatus, exposureOpenTokens, liftSettledHolds, liftHold, recoverExposure, integrityIssues, creditedAsFunded, clearReturned, TRANSITIONS };
