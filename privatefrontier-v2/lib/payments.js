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
// recorded exposure and the account goes on hold. Balances are never edited by hand.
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
  }
};
function provider(name) { const p = PROVIDERS[name]; return p && p.enabled() ? p : null; }
function liveProviderConfigured() { return Object.values(PROVIDERS).some((p) => p.live && p.enabled()); }
function payoutProviderConfigured() { return false; }
function kycProviderConfigured() { return false; }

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
  disputed: ['dispute_won', 'charged_back'],
  dispute_won: ['cleared', 'refunded', 'disputed', 'charged_back'],
  failed: [], cancelled: [], refunded: [], charged_back: []
};
function canMove(order, to) { return (TRANSITIONS[order.status] || []).includes(to); }

// ---------------- packages and orders ----------------
// Packages live in settings.finance.packages: { id, tokens, priceCents, bonusTokens, active }.
// Purchased Tokens must equal the price × the Token price exactly; any extra is a promotional
// bonus and is credited as promo.
function packages(db) { return (db.settings?.finance?.packages || []).filter((p) => p && p.active !== false); }
function validatePackage(db, p) {
  const rate = Number(require('./financeAdmin').settings(db).tokensPerUsd);
  if (!(rate > 0)) return 'Set the Token price first.';
  if (!Number.isSafeInteger(p.priceCents) || p.priceCents < 100 || p.priceCents > 100000) return 'Package prices are $1 to $1,000.';
  // tokens are in 1/100 units: $1 = rate Tokens = rate*100 units.
  if (p.tokens !== p.priceCents * rate) return 'A package gives exactly ' + rate + ' Tokens per $1 (add any extra as a bonus).';
  if (!Number.isSafeInteger(p.bonusTokens || 0) || (p.bonusTokens || 0) < 0) return 'The bonus must be 0 or more.';
  return '';
}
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

// kind 'tokens' (for yourself) or 'giftcard' (a single-use code for someone else).
function createOrder(db, user, { packageId, kind = 'tokens', providerName, termsVersion }) {
  const p = packages(db).find((x) => x.id === packageId);
  if (!p) return { error: 'That package is not on sale.' };
  const err = validatePackage(db, p);
  if (err) return { error: 'That package is not available right now.' };
  if (!provider(providerName)) return { error: 'That payment method is not available.' };
  if (!termsVersion) return { error: 'Accept the payment terms first.' };
  if (onHold(db, user.id)) return { error: 'Your account has a payment hold. Contact support.' };
  const f = fin(db);
  // Card-testing protection: at most 5 unpaid orders in an hour.
  const hourAgo = Date.now() - 3600000;
  if (f.orders.filter((o) => o.userId === user.id && o.status === 'created' && Date.parse(o.createdAt) > hourAgo).length >= 5) return { error: 'Too many unfinished payments. Wait an hour or finish the ones you started.' };
  const order = { id: id('ord'), userId: user.id, kind: kind === 'giftcard' ? 'giftcard' : 'tokens', packageId: p.id, tokens: p.tokens, bonusTokens: p.bonusTokens || 0, priceCents: p.priceCents, currency: 'USD', provider: providerName, status: 'created', termsVersion, createdAt: now(), history: [{ status: 'created', at: now() }] };
  f.orders.push(order);
  audit(db, { actorUserId: user.id, action: 'order_created', targetType: 'order', targetId: order.id, after: { kind: order.kind, priceCents: order.priceCents, tokens: order.tokens, provider: providerName } });
  return { order, url: PROVIDERS[providerName].checkoutUrl(order) };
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
  const f = fin(db);
  if (f.paymentEvents.some((e) => e.provider === providerName && e.eventId === eventId)) return { status: 200, message: 'Already processed.' };
  const record = { id: id('pev'), provider: providerName, eventId, type: String(ev.type || ''), orderId: String(ev.orderId || ''), txnId: String(ev.txnId || ''), amountCents: Number(ev.amountCents), currency: String(ev.currency || ''), feeCents: Number(ev.feeCents || 0), receivedAt: new Date(nowMs).toISOString() };
  const r = applyEvent(db, record, nowMs);
  record.result = r.error ? 'refused: ' + r.error : 'applied';
  f.paymentEvents.push(record);
  if (r.error) security.logEvent(db, { type: 'payment_event_refused', severity: 'high', detail: providerName + ' event ' + eventId + ' (' + record.type + '): ' + r.error });
  // A refused but authentic event is still acknowledged so the provider does not retry it
  // forever; it is kept for reconciliation.
  return { status: 200, message: r.error ? 'Recorded, not applied.' : 'Applied.' };
}

function applyEvent(db, ev, nowMs = Date.now()) {
  const f = fin(db);
  // Payout confirmations (withdrawals): only a verified provider event completes or fails one.
  if (ev.type === 'payout.paid' || ev.type === 'payout.failed') {
    const w = (f.withdrawals || []).find((x) => x.id === ev.orderId);
    if (!w) return { error: 'unknown withdrawal' };
    if (Number(ev.amountCents) !== w.amountCents) return { error: 'payout amount does not match' };
    return require('./cash').applyPayoutResult(db, w, ev.type === 'payout.paid' ? 'paid' : 'failed', 'webhook ' + ev.eventId);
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
  if (['captured', 'refunded', 'chargeback', 'settled'].includes(ev.type) && (ev.amountCents !== order.priceCents || ev.currency !== order.currency)) return { error: 'amount or currency does not match the order' };
  // A processing fee is below the price; a chargeback fee can be higher than a small purchase.
  const feeCap = ev.type === 'chargeback' ? 10000 : order.priceCents - 1;
  const fee = Number.isSafeInteger(ev.feeCents) && ev.feeCents >= 0 && ev.feeCents <= feeCap ? ev.feeCents : 0;
  const prov = 'provider:' + order.provider;
  const backing = order.kind === 'giftcard' ? 'giftcard:' + order.id + ':backing' : 'player:' + order.userId + ':token_backing';

  if (ev.type === 'captured') {
    order.providerTxnId = ev.txnId || null;
    journal.post(db, { kind: 'payment_captured', idemKey: 'order:' + order.id + ':captured', refs: { orderId: order.id, provider: order.provider, txnId: ev.txnId }, lines: [{ account: prov + ':clearing', currency: 'USD', amount: order.priceCents }, { account: backing, currency: 'USD', amount: -order.priceCents }] });
    if (order.kind === 'tokens') creditOrder(db, order, order.userId, 'funded_pending');
    else createPaidCard(db, order);
  } else if (ev.type === 'settled') {
    const lines = [{ account: prov + ':settled', currency: 'USD', amount: order.priceCents - fee }, { account: prov + ':clearing', currency: 'USD', amount: -order.priceCents }];
    if (fee) lines.push({ account: 'expense:provider_fees', currency: 'USD', amount: fee });
    journal.post(db, { kind: 'payment_settled', idemKey: 'order:' + order.id + ':settled', refs: { orderId: order.id }, lines });
    order.settledAt = new Date(nowMs).toISOString();
    order.feeCents = fee;
  } else if (ev.type === 'dispute_opened') {
    order.statusBeforeDispute = order.status;
    hold(db, order.userId, 'Payment dispute on order ' + order.id, order.id);
    if (order.creditedUserId && order.creditedUserId !== order.userId) hold(db, order.creditedUserId, 'Payment dispute on a gift card you redeemed (' + order.id + ')', order.id);
    flag(db, order.userId, 'payment_dispute', 'Dispute opened on order ' + order.id);
  } else if (ev.type === 'dispute_won') {
    releaseHolds(db, order.id);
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
// any promotional bonus. Each can only happen once (idempotency keys).
function creditOrder(db, order, userId, pool) {
  const finance = require('./finance');
  const tx = finance.credit(db, { userId, amountCents: order.tokens, type: 'payment_credit', pool, fundingRef: 'order:' + order.id, idemKey: 'order:' + order.id + ':credit', note: 'Token purchase (' + money(order.tokens) + ' for $' + (order.priceCents / 100).toFixed(2) + ')' });
  if (order.bonusTokens > 0) appendLedger(db, { userId, amountCents: order.bonusTokens, type: 'promo_grant', pool: 'promo', idemKey: 'order:' + order.id + ':bonus', note: 'Purchase bonus (promotional)' });
  order.creditedUserId = userId;
  order.creditTransactionId = tx.id;
  notify(db, userId, 'wallet', 'Tokens added', money(order.tokens) + ' were added. They become fully usable once the payment clears.', '/wallet');
  return tx;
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
// they are still there; the rest is an exposure, and the account goes on hold. An unredeemed
// paid gift card is disabled.
function reverseOrder(db, order, label, fee, nowMs) {
  const finance = require('./finance');
  const f = fin(db);
  let shortfall = 0;
  if (order.kind === 'giftcard' && !order.creditedUserId) {
    const card = (db.giftCards || []).find((c) => c.id === order.giftCardId);
    if (card && !card.disabledAt) { card.disabledAt = new Date(nowMs).toISOString(); card.disabledReason = label + ' on the payment'; }
  } else if (order.creditedUserId) {
    const uid = order.creditedUserId;
    const have = finance.poolBalances(db, uid);
    const fromPending = Math.min(order.tokens, Math.max(0, have.funded_pending));
    const fromFunded = Math.min(order.tokens - fromPending, Math.max(0, have.funded));
    const groupId = id('grp');
    if (fromPending) appendLedger(db, { userId: uid, amountCents: -fromPending, type: 'payment_reversal', pool: 'funded_pending', groupId, idemKey: 'order:' + order.id + ':reverse:pending', note: label + ' of order ' + order.id });
    if (fromFunded) appendLedger(db, { userId: uid, amountCents: -fromFunded, type: 'payment_reversal', pool: 'funded', groupId, idemKey: 'order:' + order.id + ':reverse:funded', note: label + ' of order ' + order.id });
    shortfall = order.tokens - fromPending - fromFunded;
    if (order.bonusTokens > 0) {
      const promo = Math.min(order.bonusTokens, Math.max(0, finance.poolBalances(db, uid).promo));
      if (promo) appendLedger(db, { userId: uid, amountCents: -promo, type: 'payment_reversal', pool: 'promo', groupId, idemKey: 'order:' + order.id + ':reverse:bonus', note: label + ': purchase bonus' });
    }
    hold(db, uid, label + ' on order ' + order.id, order.id);
  }
  // Money leaves the provider back to the payer. Only the Tokens actually taken back release
  // their backing; the part already spent was booked as revenue or moved into a cash stake, so
  // it is a chargeback loss now (never a positive backing balance).
  const source = order.settledAt ? 'settled' : 'clearing';
  const taken = order.creditedUserId ? order.tokens - shortfall : 0;
  const releasedCents = order.creditedUserId ? Math.floor(order.priceCents * taken / order.tokens) : order.priceCents;
  const lostCents = order.priceCents - releasedCents;
  const backingAccount = order.creditedUserId ? 'player:' + order.creditedUserId + ':token_backing' : 'giftcard:' + order.id + ':backing';
  const lines = [{ account: 'provider:' + order.provider + ':' + source, currency: 'USD', amount: -order.priceCents }];
  if (releasedCents) lines.push({ account: backingAccount, currency: 'USD', amount: releasedCents });
  if (lostCents) lines.push({ account: 'expense:chargeback_losses', currency: 'USD', amount: lostCents });
  if (label === 'Chargeback' && fee) lines.push({ account: 'expense:chargebacks', currency: 'USD', amount: fee }, { account: 'provider:' + order.provider + ':' + source, currency: 'USD', amount: -fee });
  journal.post(db, { kind: label === 'Chargeback' ? 'payment_chargeback' : 'payment_refunded', idemKey: 'order:' + order.id + ':reversed', refs: { orderId: order.id }, lines });
  if (shortfall > 0) {
    const rate = Number(require('./financeAdmin').settings(db).tokensPerUsd) || 0;
    const exposure = { id: id('exp'), userId: order.creditedUserId, orderId: order.id, tokens: shortfall, usdCents: rate ? Math.ceil(shortfall / rate) : null, reason: label + ' after the Tokens were spent', createdAt: new Date(nowMs).toISOString(), resolvedAt: null };
    f.exposures.push(exposure);
    flag(db, order.creditedUserId, 'chargeback_exposure', label + ' of ' + order.id + ' with ' + money(shortfall) + ' already spent');
  }
  if (label === 'Chargeback') flag(db, order.userId, 'chargeback', 'Chargeback on order ' + order.id);
  audit(db, { action: label === 'Chargeback' ? 'payment_charged_back' : 'payment_refunded', targetType: 'order', targetId: order.id, after: { shortfallTokens: shortfall, creditedUserId: order.creditedUserId || null } });
}

// Purchased-Token backing follows the purchased Tokens a player still has (wallet plus what is
// locked in unfinished Token matches) at the fixed Token price. When purchased Tokens are used
// up (shop, VIP, tips, a lost Token match) the backing for them becomes earned revenue; when an
// owner decision change gives them back, that revenue is reversed. Run by the server tick, so
// between ticks the liability is only ever overstated, never understated.
function syncTokenBacking(db) {
  const rate = Number(require('./financeAdmin').settings(db).tokensPerUsd) || 0;
  if (!(rate > 0) || !db.finance || !Array.isArray(db.finance.journal) || !db.finance.journal.length) return false;
  const active = new Set((db.matches || []).filter((m) => !['settled', 'cancelled', 'no_contest'].includes(m.status)).map((m) => m.id));
  const tokens = new Map();
  for (const e of db.ledger || []) {
    if (!e.userId || (e.pool !== 'funded' && e.pool !== 'funded_pending')) continue;
    let n = Number(e.amountCents || 0);
    // Locked in an unfinished Token match: still the player's, so the backing stays.
    if (e.matchId && active.has(e.matchId) && (e.type === 'match_lock' || e.type === 'match_refund')) n = 0;
    tokens.set(e.userId, (tokens.get(e.userId) || 0) + n);
  }
  const backing = new Map();
  for (const [acc, amount] of Object.entries(journal.balances(db))) {
    const m = /^player:(.+):token_backing$/.exec(acc);
    if (m && amount) backing.set(m[1], -amount);
  }
  const last = (db.ledger || []).at(-1)?.id || 'none';
  let changed = false;
  for (const uid of new Set([...tokens.keys(), ...backing.keys()])) {
    const target = Math.floor(Math.max(0, tokens.get(uid) || 0) / rate);
    const diff = (backing.get(uid) || 0) - target;
    if (!diff) continue;
    journal.post(db, { kind: diff > 0 ? 'token_spend' : 'token_spend_reversal', idemKey: 'backing:' + uid + ':' + last, refs: { userId: uid }, note: diff > 0 ? 'Purchased Tokens used' : 'Purchased Tokens given back', lines: [{ account: 'player:' + uid + ':token_backing', currency: 'USD', amount: diff }, { account: 'revenue:token_spend', currency: 'USD', amount: -diff }] });
    changed = true;
  }
    return changed;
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
    if (order.creditedUserId) {
      const have = require('./finance').poolBalances(db, order.creditedUserId);
      const move = Math.min(order.tokens, Math.max(0, have.funded_pending));
      if (move > 0) {
        const groupId = id('grp');
        appendLedger(db, { userId: order.creditedUserId, amountCents: -move, type: 'payment_cleared', pool: 'funded_pending', groupId, idemKey: 'order:' + order.id + ':clear:out', note: 'Payment cleared' });
        appendLedger(db, { userId: order.creditedUserId, amountCents: move, type: 'payment_cleared', pool: 'funded', groupId, fundingRef: 'order:' + order.id, idemKey: 'order:' + order.id + ':clear:in', note: 'Payment cleared' });
      }
    }
    setStatus(order, 'cleared', nowMs);
    changed = true;
  }
  return changed;
}

// ---------------- holds and risk flags ----------------
function hold(db, userId, reason, orderId = null) {
  if (!userId) return null;
  const h = { id: id('hold'), userId, reason, orderId, createdAt: now(), releasedAt: null };
  fin(db).holds.push(h);
  notify(db, userId, 'security', 'Payment hold', 'Some payment features on your account are on hold: ' + reason + '. Support can explain.', '/support');
  return h;
}
function releaseHolds(db, orderId) { for (const h of fin(db).holds) if (h.orderId === orderId && !h.releasedAt) h.releasedAt = now(); }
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
    if (!g || !g.fundingSourceId || !(f.fundingSources || []).some((x) => x.id === g.fundingSourceId && x.verifiedAt)) issues.push({ key: 'grant_without_funding:' + e.id, severity: 'critical', text: 'Transaction ' + e.id + ' added paid Tokens from a grant without verified funding.' });
  }
  for (const [ref, total] of credited) { const o = orders.get(ref.slice(6)); if (o && total > o.tokens) issues.push({ key: 'order_overcredited:' + o.id, severity: 'critical', text: 'Order ' + o.id + ' credited ' + money(total) + ' for ' + money(o.tokens) + '.' }); }
  return issues;
}

module.exports = { PROVIDERS, provider, liveProviderConfigured, payoutProviderConfigured, kycProviderConfigured, packages, validatePackage, setPackages, createOrder, receiveWebhook, applyEvent, creditOrder, clearDue, syncTokenBacking, hold, onHold, releaseHolds, integrityIssues, TRANSITIONS };
