// Gift cards: admin-issued codes that add Tokens to a player's wallet when redeemed.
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
  return (db.giftCards || []).find((card) => normalizeCode(card.code) === wanted) || null;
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

  // Existing (staff-made) gift cards are promotional; the key makes a second credit impossible.
  const tx = appendLedger(db, { userId: user.id, amountCents: card.amountCents, type: 'gift_card_redeem', pool: 'promo', idemKey: 'giftcard:' + card.id + ':' + user.id, note: 'Gift card ' + maskCode(card.code) + ' redeemed' });
  card.redemptions = Array.isArray(card.redemptions) ? card.redemptions : [];
  card.redemptions.push({ userId: user.id, transactionId: tx.id, redeemedAt: now() });
  user.giftCardFailedAttempts = [];
  notify(db, user.id, 'wallet', 'Gift card redeemed', money(card.amountCents) + ' was added to your wallet.', '/wallet');
  audit(db, { actorUserId: user.id, action: 'gift_card_redeemed', targetType: 'gift_card', targetId: card.id, after: { amountCents: card.amountCents, transactionId: tx.id, uses: card.redemptions.length, maxRedemptions: card.maxRedemptions } });
  return { card, transaction: tx };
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
  } else {
    if (!card.disabledAt) return { error: 'Gift card is already active.' };
    card.disabledAt = null;
    card.disabledByUserId = null;
    card.disabledReason = null;
  }
  audit(db, { actorUserId: admin.id, action: disabled ? 'gift_card_disabled' : 'gift_card_enabled', targetType: 'gift_card', targetId: card.id, after: { reason: cleanReason || null } });
  return { card };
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
  maskCode,
  giftCardStatus,
  findGiftCard,
  createGiftCards,
  redeemGiftCard,
  setGiftCardDisabled,
  giftCardTotals
};
