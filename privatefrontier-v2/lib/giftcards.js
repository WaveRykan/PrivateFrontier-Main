// Gift cards: codes that add backed Tokens to a player's wallet when redeemed. 1 Token = $1:
//   - a paid card carries the money the buyer paid (giftcard:<order>:backing);
//   - a staff card is paid for in advance: its full value (value x uses) is set aside from
//     business funds (owner) or the creator's funded staff budget (reserved:giftcard:<id>).
//     Disabling the card or its expiry gives back what was not redeemed.
// Every redemption is a normal ledger entry (type gift_card_redeem), so balances,
// transaction history and the audit log stay the single source of truth.
const crypto = require('crypto');
const { id, now, money, appendLedger, audit, notify } = require('./store');

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O or 1/I confusion
const MAX_AMOUNT_CENTS = 100000;      // 1,000 Tokens per card
const MAX_BATCH = 50;
const MAX_REDEMPTIONS = 10000;
const FAILED_ATTEMPT_LIMIT = 5;
const FAILED_ATTEMPT_WINDOW_MS = 15 * 60 * 1000;

function normalizeCode(value = '') {
  return String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function generateCode() {
  const block = () => Array.from({ length: 4 }, () => CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]).join('');
  return `TB-${block()}-${block()}-${block()}`;
}

// Paid gift cards (bought through a verified payment, lib/payments.js) use 24 random characters
// (120 bits) and are stored only as a keyed hash, plus an encrypted copy the buyer can view.
function generateSecureCode() {
  const block = () => Array.from({ length: 4 }, () => CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)]).join('');
  return `TB-${block()}-${block()}-${block()}-${block()}-${block()}-${block()}`;
}
function hashCode(code) {
  const key = require('./security').derivedKey('giftcard-code-v1');
  const clean = normalizeCode(code);
  return key ? crypto.createHmac('sha256', key).update(clean).digest('hex') : crypto.createHash('sha256').update(clean).digest('hex');
}
function encryptCode(code) {
  const key = require('./security').derivedKey('giftcard-enc-v1');
  if (!key) return null;
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([c.update(String(code), 'utf8'), c.final()]);
  return [iv.toString('base64'), c.getAuthTag().toString('base64'), data.toString('base64')].join('.');
}
function decryptCode(blob) {
  const key = require('./security').derivedKey('giftcard-enc-v1');
  if (!key || !blob) return null;
  try {
    const [iv, tag, data] = String(blob).split('.').map((x) => Buffer.from(x, 'base64'));
    const d = crypto.createDecipheriv('aes-256-gcm', key, iv); d.setAuthTag(tag);
    return Buffer.concat([d.update(data), d.final()]).toString('utf8');
  } catch { return null; }
}

function maskCode(code = '') {
  const clean = String(code || '');
  return clean.length <= 4 ? clean : '••••' + clean.slice(-4);
}

function giftCardStatus(card, nowMs = Date.now()) {
  if (!card) return 'missing';
  if (card.disabledAt) return 'disabled';
  if (card.expiresAt && Date.parse(card.expiresAt) <= nowMs) return 'expired';
  if ((card.redemptions || []).length >= Number(card.maxRedemptions || 1)) return 'used_up';
  return 'active';
}

function findGiftCard(db, input) {
  const wanted = normalizeCode(input);
  if (!wanted) return null;
  const hashed = (db.giftCards || []).some((c) => c.codeHash) ? hashCode(wanted) : null;
  return (db.giftCards || []).find((card) => (card.code && normalizeCode(card.code) === wanted) || (hashed && card.codeHash === hashed)) || null;
}

function recentFailures(user, nowMs = Date.now()) {
  return (Array.isArray(user.giftCardFailedAttempts) ? user.giftCardFailedAttempts : [])
    .filter((at) => nowMs - Date.parse(at) < FAILED_ATTEMPT_WINDOW_MS);
}

function createGiftCards(db, admin, input = {}, nowMs = Date.now()) {
  const amountCents = Math.round(Number(input.amountTokens || 0) * 100);
  const quantity = Math.floor(Number(input.quantity || 1));
  const maxRedemptions = Math.floor(Number(input.maxRedemptions || 1));
  const label = String(input.label || '').trim().slice(0, 80);
  const customCode = String(input.customCode || '').trim().toUpperCase();
  let expiresAt = null;

  if (!Number.isFinite(amountCents) || amountCents < 1 || amountCents > MAX_AMOUNT_CENTS) return { error: 'Gift card value must be between 0.01 and ' + money(MAX_AMOUNT_CENTS) + '.' };
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_BATCH) return { error: 'Create between 1 and ' + MAX_BATCH + ' gift cards at a time.' };
  if (!Number.isInteger(maxRedemptions) || maxRedemptions < 1 || maxRedemptions > MAX_REDEMPTIONS) return { error: 'Uses per code must be between 1 and ' + MAX_REDEMPTIONS + '.' };
  if (input.expiresAt) {
    const ms = Date.parse(String(input.expiresAt));
    if (!Number.isFinite(ms)) return { error: 'Choose a valid expiry date.' };
    if (ms <= nowMs) return { error: 'The expiry date must be in the future.' };
    expiresAt = new Date(ms).toISOString();
  }
  if (customCode) {
    if (quantity !== 1) return { error: 'A custom code can only be used when creating one gift card.' };
    if (!/^[A-Z0-9][A-Z0-9-]{3,23}$/.test(customCode)) return { error: 'Custom codes use 4-24 letters, numbers or dashes.' };
    if (findGiftCard(db, customCode)) return { error: 'That code already exists.' };
  }

  db.giftCards = Array.isArray(db.giftCards) ? db.giftCards : [];
  const batchId = quantity > 1 ? id('gfb') : null;
  const fundFrom = require('./roles').isOwner(admin) ? 'business' : 'staff:' + admin.id;
  { const problem = fundFrom === 'business' ? require('./economy').fundingProblem(db, amountCents * maxRedemptions * quantity) : (require('./economy').reservedLeft(db, fundFrom) < amountCents * maxRedemptions * quantity ? 'Your funded staff budget is too small for these cards.' : '');
    if (problem) return { error: 'Gift cards must be funded before they are created. ' + problem }; }
  const cards = [];
  for (let i = 0; i < quantity; i++) {
    let code = customCode || generateCode();
    while (!customCode && findGiftCard(db, code)) code = generateCode();
    const card = {
      id: id('gft'),
      code,
      amountCents,
      maxRedemptions,
      redemptions: [],
      label: label || null,
      batchId,
      expiresAt,
      disabledAt: null,
      disabledByUserId: null,
      disabledReason: null,
      createdByUserId: admin.id,
      createdAt: now()
    };
    const held = require('./economy').reserve(db, { key: 'giftcard:' + card.id, amountCents: amountCents * maxRedemptions, from: fundFrom, actorUserId: admin.id, reason: 'Gift card ' + (label || card.id) });
    if (held.error) return { error: held.error };
    card.fundedFrom = fundFrom;
    db.giftCards.push(card);
    cards.push(card);
  }
  audit(db, {
    actorUserId: admin.id,
    action: 'gift_cards_created',
    targetType: 'gift_card',
    targetId: cards.length === 1 ? cards[0].id : batchId,
    after: { quantity, amountCents, maxRedemptions, expiresAt, label: label || null, custom: Boolean(customCode) }
  });
  return { cards };
}

function redeemGiftCard(db, user, input, nowMs = Date.now()) {
  const failures = recentFailures(user, nowMs);
  if (failures.length >= FAILED_ATTEMPT_LIMIT) {
    const retryMs = FAILED_ATTEMPT_WINDOW_MS - (nowMs - Date.parse(failures[0]));
    return { error: 'Too many wrong codes. Try again in ' + Math.max(1, Math.ceil(retryMs / 60000)) + ' minutes.', locked: true };
  }
  const code = normalizeCode(input);
  if (code.length < 4) return { error: 'Enter the gift card code.' };
  const card = findGiftCard(db, code);
  if (!card) {
    user.giftCardFailedAttempts = [...failures, new Date(nowMs).toISOString()];
    const left = FAILED_ATTEMPT_LIMIT - user.giftCardFailedAttempts.length;
    return { error: 'That gift card code is not valid.' + (left > 0 && left < 3 ? ' ' + left + ' attempt' + (left === 1 ? '' : 's') + ' left before a short lock.' : ''), counted: true };
  }
  if ((card.redemptions || []).some((r) => r.userId === user.id)) return { error: 'You already redeemed this gift card.' };
  // Staff cannot turn a card they made into Tokens for themselves.
  if (card.createdByUserId && card.createdByUserId === user.id) return { error: 'You cannot redeem a gift card you created.' };
  const status = giftCardStatus(card, nowMs);
  if (status === 'disabled') return { error: 'This gift card has been disabled.' };
  if (status === 'expired') return { error: 'This gift card has expired.' };
  if (status === 'used_up') return { error: 'This gift card has already been used.' };

  let tx;
  if (card.paid && card.orderId) {
    // A paid card: the purchased Tokens follow the payment (clearing until it clears), and any
    // extra value the owner added on top is promotional.
    const order = (db.finance?.orders || []).find((o) => o.id === card.orderId);
    if (!order || !['captured', 'settled', 'cleared', 'dispute_won'].includes(order.status)) return { error: 'This gift card cannot be used right now. Contact support.' };
    if (require('./payments').onHold(db, user.id)) return { error: 'Your account has a payment hold. Contact support.' };
    tx = require('./finance').credit(db, { userId: user.id, amountCents: order.tokens, type: 'gift_card_redeem', pool: order.instant || ['settled', 'cleared'].includes(order.status) ? 'funded' : 'funded_pending', fundingRef: 'order:' + order.id, idemKey: 'giftcard:' + card.id + ':' + user.id, note: 'Gift card ••••' + card.last4 + ' redeemed' });
    order.creditedUserId = user.id;
    // The money behind the card now backs the redeemer's purchased Tokens.
    require('./journal').post(db, { kind: 'giftcard_redeemed', idemKey: 'giftcard:' + card.id + ':backing', refs: { orderId: order.id, cardId: card.id, userId: user.id }, lines: [{ account: 'giftcard:' + order.id + ':backing', currency: 'USD', amount: order.priceCents }, { account: 'player:' + user.id + ':token_backing', currency: 'USD', amount: -order.priceCents }] });
    // Extra value the owner added was backed from business funds when it was added.
    if (Number(card.extraCents || card.promoExtraCents) > 0) require('./economy').payFromReserve(db, 'giftcard:' + card.id, { userId: user.id, amountCents: Number(card.extraCents || card.promoExtraCents), type: 'gift_card_redeem', fundingRef: 'giftcard:' + card.id + ':extra', idemKey: 'giftcard:' + card.id + ':' + user.id + ':extra', note: 'Gift card extra value (backed by TokenBlox)' });
  } else {
    // Staff-made cards pay out of the money set aside when they were made; a card from before
    // the backed economy has nothing set aside and cannot be redeemed any more (it never
    // creates unbacked Tokens). The key makes a second credit impossible.
    const paid = require('./economy').payFromReserve(db, 'giftcard:' + card.id, { userId: user.id, amountCents: card.amountCents, type: 'gift_card_redeem', fundingRef: 'giftcard:' + card.id, idemKey: 'giftcard:' + card.id + ':' + user.id, note: 'Gift card ' + maskCode(card.code) + ' redeemed' });
    if (paid.error) return { error: 'This gift card is not funded, so it cannot be redeemed. Contact support.' };
    tx = paid.transaction;
  }
  card.redemptions = Array.isArray(card.redemptions) ? card.redemptions : [];
  card.redemptions.push({ userId: user.id, transactionId: tx.id, redeemedAt: now() });
  user.giftCardFailedAttempts = [];
  notify(db, user.id, 'wallet', 'Gift card redeemed', money(card.amountCents + Number(card.promoExtraCents || 0)) + ' was added to your wallet.', '/wallet');
  audit(db, { actorUserId: user.id, action: 'gift_card_redeemed', targetType: 'gift_card', targetId: card.id, after: { amountCents: card.amountCents, transactionId: tx.id, uses: card.redemptions.length, maxRedemptions: card.maxRedemptions } });
  return { card, transaction: tx };
}

// Adding value to a paid gift card beyond what was paid (owner's rule, section 7):
//   - staff can never do it;
//   - the owner must confirm the exact sentence, give a reason and have a fresh two-step code;
//   - the extra is always promotional (it can never be withdrawn or staked for cash).
const OVERRIDE_TEXT = 'I understand that I am issuing additional Token value beyond the original purchase amount.';
function addExtraValue(db, actor, card, requestedTokens, { acknowledged = false, reason = '', mfaFresh = false } = {}) {
  if (!card || !card.paid) return { error: 'Only paid gift cards have a purchase value to compare with.' };
  const order = (db.finance?.orders || []).find((o) => o.id === card.orderId);
  const requested = Math.round(Number(requestedTokens) * 100);
  if (!order || !Number.isSafeInteger(requested) || requested <= 0) return { error: 'Enter the total Token value you want the card to have.' };
  if (requested <= order.tokens) return { error: 'The card already carries ' + money(order.tokens) + ' from its purchase.' };
  if (!require('./roles').isOwner(actor)) {
    audit(db, { actorUserId: actor.id, action: 'gift_card_override_refused', targetType: 'gift_card', targetId: card.id, after: { requested, paidTokens: order.tokens } });
    return { error: 'This card was bought for ' + money(order.tokens) + '. Only the owner can add more value.' };
  }
  if (!acknowledged) return { error: 'Warning: this is more than the ' + money(order.tokens) + ' that was paid for. Tick "' + OVERRIDE_TEXT + '" to continue.', warning: true };
  const r = String(reason || '').trim().slice(0, 300);
  if (r.length < 10) return { error: 'Write a reason (10 characters or more).' };
  if (!mfaFresh) return { error: 'Enter your two-step code first.' };
  if ((card.redemptions || []).length) return { error: 'This card was already redeemed.' };
  const extra = requested - order.tokens;
  // No override may manufacture money: the extra Tokens are backed from business funds now.
  const held = require('./economy').reserve(db, { key: 'giftcard:' + card.id, amountCents: require('./finance').backingOf(db, extra), from: 'business', actorUserId: actor.id, reason: 'Extra gift card value: ' + r });
  if (held.error) return { error: 'Adding ' + money(extra) + ' costs $' + (extra / 100).toFixed(2) + ' of business money. ' + held.error };
  card.extraCents = extra;
  card.overrides = [...(card.overrides || []), { byUserId: actor.id, at: now(), paidTokens: order.tokens, paidCents: order.priceCents, extraTokens: extra, reason: r, acknowledged: OVERRIDE_TEXT }];
  audit(db, { actorUserId: actor.id, action: 'gift_card_extra_value', targetType: 'gift_card', targetId: card.id, before: { tokens: order.tokens }, after: { extraBackedTokens: extra, fundingCents: require('./finance').backingOf(db, extra), paidCents: order.priceCents }, reason: r });
  require('./security').logEvent(db, { type: 'gift_card_override', severity: 'medium', userId: actor.id, detail: '@' + actor.username + ' added ' + money(extra) + ' of business-funded value to a ' + money(order.tokens) + ' paid gift card: ' + r });
  return { ok: true, extraCents: extra };
}

function setGiftCardDisabled(db, admin, cardId, disabled, reason = '') {
  const card = (db.giftCards || []).find((item) => item.id === cardId);
  if (!card) return { error: 'Gift card not found.' };
  const cleanReason = String(reason || '').trim().slice(0, 300);
  if (disabled) {
    if (card.disabledAt) return { error: 'Gift card is already disabled.' };
    card.disabledAt = now();
    card.disabledByUserId = admin.id;
    card.disabledReason = cleanReason || null;
    if (!card.paid) require('./economy').release(db, 'giftcard:' + card.id, { actorUserId: admin.id, reason: 'Gift card disabled' });
  } else {
    if (!card.disabledAt) return { error: 'Gift card is already active.' };
    if (!card.paid) {
      const left = (Number(card.maxRedemptions || 1) - (card.redemptions || []).length) * Number(card.amountCents || 0);
      const from = require('./roles').isOwner(admin) ? 'business' : 'staff:' + admin.id;
      const held = left > 0 ? require('./economy').reserve(db, { key: 'giftcard:' + card.id, amountCents: left, from, actorUserId: admin.id, reason: 'Gift card enabled again' }) : { ok: true };
      if (held.error) return { error: 'The card needs funding again first. ' + held.error };
    }
    card.disabledAt = null;
    card.disabledByUserId = null;
    card.disabledReason = null;
  }
  audit(db, { actorUserId: admin.id, action: disabled ? 'gift_card_disabled' : 'gift_card_enabled', targetType: 'gift_card', targetId: card.id, after: { reason: cleanReason || null } });
  return { card };
}

// Server tick: an expired staff card gives back the money that was set aside for it.
function releaseExpired(db, nowMs = Date.now()) {
  let changed = false;
  for (const card of db.giftCards || []) {
    if (card.paid || card.fundsReleasedAt || giftCardStatus(card, nowMs) !== 'expired') continue;
    require('./economy').release(db, 'giftcard:' + card.id, { reason: 'Gift card expired' });
    card.fundsReleasedAt = new Date(nowMs).toISOString(); changed = true;
  }
  return changed;
}

function giftCardTotals(db, nowMs = Date.now()) {
  const cards = db.giftCards || [];
  let redeemedCents = 0, outstandingCents = 0, redemptions = 0;
  for (const card of cards) {
    const used = (card.redemptions || []).length;
    redemptions += used;
    redeemedCents += used * Number(card.amountCents || 0);
    if (giftCardStatus(card, nowMs) === 'active') outstandingCents += (Number(card.maxRedemptions || 1) - used) * Number(card.amountCents || 0);
  }
  return { count: cards.length, active: cards.filter((card) => giftCardStatus(card, nowMs) === 'active').length, redemptions, redeemedCents, outstandingCents };
}

module.exports = {
  FAILED_ATTEMPT_LIMIT,
  normalizeCode,
  generateCode,
  generateSecureCode,
  hashCode,
  encryptCode,
  decryptCode,
  addExtraValue,
  OVERRIDE_TEXT,
  maskCode,
  giftCardStatus,
  findGiftCard,
  createGiftCards,
  redeemGiftCard,
  setGiftCardDisabled,
  giftCardTotals,
  releaseExpired
};
