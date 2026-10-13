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

// The readable code of a staff/owner card: the old plain field, or the encrypted copy (S1,
// security review, October 2026). Only the owner and the card's creator are ever shown it.
function codeOf(card) { return card ? (card.code || decryptCode(card.codeEnc) || '') : ''; }

function maskCode(code = '') {
  const clean = String(code || '');
  return clean.length <= 4 ? clean : '••••' + clean.slice(-4);
}

function giftCardStatus(card, nowMs = Date.now()) {
  if (!card) return 'missing';
  if (card.refundedAt) return 'refunded';
  if (card.disabledAt) return 'disabled';
  if (card.inventory && !card.activatedAt) return 'inventory';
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
  const reason = String(input.reason || '').trim().slice(0, 300);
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
  // Staff cards are paid from the staff member's budget, so they follow the same limits as a staff
  // grant: the largest single grant, the budget's daily and monthly limits (grants and cards count
  // together) and the daily limit for creating Tokens (finance review, October 2026).
  if (fundFrom !== 'business') { const problem = staffLimitProblem(db, admin, amountCents * maxRedemptions * quantity, nowMs); if (problem) return { error: problem }; }
  // Each card is set aside on its own, and each rounds its own reserve up, so the check is the
  // sum of those per-card amounts: a batch is made in full or not at all.
  { const problem = fundFrom === 'business' ? require('./economy').fundingProblemEach(db, Array(quantity).fill(amountCents * maxRedemptions)) : (require('./economy').reservedLeft(db, fundFrom) < amountCents * maxRedemptions * quantity ? 'Your funded staff budget is too small for these cards.' : '');
    if (problem) return { error: 'Gift cards must be funded before they are created. ' + problem }; }
  const cards = [], codes = [];
  // With a permanent key the code is stored only as a keyed hash plus an encrypted copy, like paid
  // and reseller cards; without one (dev/tests) it stays plain and the tick seals it later.
  const seal = Boolean(encryptCode('TEST'));
  for (let i = 0; i < quantity; i++) {
    let code = customCode || generateCode();
    while (!customCode && findGiftCard(db, code)) code = generateCode();
    const card = {
      id: id('gft'),
      ...(seal ? { codeHash: hashCode(code), codeEnc: encryptCode(code), last4: String(code).slice(-4) } : { code }),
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
    if (held.error) {
      // Never leave half a batch: the cards made so far are removed and their money goes back.
      for (const c of cards) require('./economy').release(db, 'giftcard:' + c.id, { actorUserId: admin.id, reason: 'Gift card batch not completed' });
      const made = new Set(cards.map((c) => c.id));
      db.giftCards = db.giftCards.filter((c) => !made.has(c.id));
      return { error: held.error };
    }
    card.fundedFrom = fundFrom;
    db.giftCards.push(card);
    cards.push(card); codes.push(code);
  }
  audit(db, {
    actorUserId: admin.id,
    action: 'gift_cards_created',
    targetType: 'gift_card',
    targetId: cards.length === 1 ? cards[0].id : batchId,
    after: { quantity, amountCents, maxRedemptions, expiresAt, label: label || null, custom: Boolean(customCode), fundedFrom: fundFrom },
    reason
  });
  return { cards, codes };
}

// Tick job: older staff/owner cards still hold their code in plain text. Each one gets a keyed hash
// and an encrypted copy, and the plain code is removed only after both read back correctly, so no
// card is ever lost. Without a permanent key nothing changes. Returns how many were sealed.
function sealPlainCodes(db) {
  if (!encryptCode('TEST')) return 0;
  let n = 0;
  for (const card of db.giftCards || []) {
    if (!card || !card.code || card.paid || card.inventory) continue;
    const code = String(card.code), codeHash = hashCode(code), codeEnc = encryptCode(code);
    if (!codeEnc || decryptCode(codeEnc) !== code || hashCode(normalizeCode(code)) !== codeHash) continue;
    Object.assign(card, { codeHash, codeEnc, last4: card.last4 || code.slice(-4) });
    delete card.code;
    n++;
  }
  return n;
}

function staffLimitProblem(db, staff, totalCents, nowMs = Date.now()) {
  const fa = require('./financeAdmin'), s = fa.settings(db), b = fa.staffBudget(db, staff.id);
  if (totalCents > s.staffGrantMaxCents) return 'Staff gift cards can hold at most ' + money(s.staffGrantMaxCents) + ' in total per batch (the largest staff grant). Ask the owner for more.';
  if (b && b.dailyCents && fa.staffGrantedSince(db, staff.id, nowMs - 86400000) + totalCents > b.dailyCents) return 'This would pass your daily grant limit (grants and gift cards count together).';
  if (b && b.monthlyCents && fa.staffGrantedSince(db, staff.id, nowMs - 30 * 86400000) + totalCents > b.monthlyCents) return 'This would pass your monthly grant limit (grants and gift cards count together).';
  return require('./security').staffMintCheck(db, staff, totalCents, 'gift cards');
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
  if (status === 'refunded') return { error: 'This gift card was refunded and cannot be used.' };
  if (status === 'inventory') return { error: 'This gift card is not active yet. If you bought it from a reseller, contact support with your order.' };
  if (status === 'disabled') return { error: 'This gift card has been disabled.' };
  if (status === 'expired') return { error: 'This gift card has expired.' };
  if (status === 'used_up') return { error: 'This gift card has already been used.' };

  let tx, extraCredited = 0;
  if (card.paid && card.orderId) {
    // A paid card: the purchased Tokens follow the payment (clearing until it clears), and any
    // extra value the owner added on top is promotional.
    const order = (db.finance?.orders || []).find((o) => o.id === card.orderId);
    if (!order || !['captured', 'settled', 'cleared', 'dispute_won'].includes(order.status)) return { error: 'This gift card cannot be used right now. Contact support.' };
    if (require('./payments').onHold(db, user.id)) return { error: 'Your account has a payment hold. Contact support.' };
    tx = require('./finance').credit(db, { userId: user.id, amountCents: order.tokens, type: 'gift_card_redeem', pool: order.instant || ['settled', 'cleared'].includes(order.status) ? 'funded' : 'funded_pending', fundingRef: 'order:' + order.id, idemKey: 'giftcard:' + card.id + ':' + user.id, note: 'Gift card ••••' + card.last4 + ' redeemed' });
    order.creditedUserId = user.id;
    // The money behind the card now backs the redeemer's purchased Tokens.
    require('./journal').post(db, { kind: 'giftcard_redeemed', idemKey: 'giftcard:' + card.id + ':backing', refs: { orderId: order.id, cardId: card.id, userId: user.id }, lines: [{ account: 'giftcard:' + order.id + ':backing', currency: 'USD', amount: require('./payments').backingCents(db, order) }, { account: 'player:' + user.id + ':token_backing', currency: 'USD', amount: -require('./payments').backingCents(db, order) }] });
    // Extra value the owner added was backed from business funds when it was added.
    if (Number(card.extraCents || card.promoExtraCents) > 0) {
      const extra = require('./economy').payFromReserve(db, 'giftcard:' + card.id, { userId: user.id, amountCents: Number(card.extraCents || card.promoExtraCents), type: 'gift_card_redeem', fundingRef: 'giftcard:' + card.id + ':extra', idemKey: 'giftcard:' + card.id + ':' + user.id + ':extra', note: 'Gift card extra value (backed by TokenBlox)' });
      if (extra.ok) extraCredited = extra.transaction.amountCents;
    }
    // The card is used up: anything still set aside for it goes back to the business.
    require('./economy').release(db, 'giftcard:' + card.id, { reason: 'Paid gift card redeemed' });
  } else {
    // Staff-made cards pay out of the money set aside when they were made; a card from before
    // the backed economy has nothing set aside and cannot be redeemed any more (it never
    // creates unbacked Tokens). The key makes a second credit impossible.
    const paid = require('./economy').payFromReserve(db, 'giftcard:' + card.id, { userId: user.id, amountCents: card.amountCents, type: 'gift_card_redeem', fundingRef: 'giftcard:' + card.id, idemKey: 'giftcard:' + card.id + ':' + user.id, note: 'Gift card ••••' + (card.last4 || String(card.code || '').slice(-4)) + ' redeemed' });
    if (paid.error) return { error: 'This gift card is not funded, so it cannot be redeemed. Contact support.' };
    tx = paid.transaction;
  }
  card.redemptions = Array.isArray(card.redemptions) ? card.redemptions : [];
  card.redemptions.push({ userId: user.id, transactionId: tx.id, redeemedAt: now() });
  user.giftCardFailedAttempts = [];
  const creditedCents = Number(tx.amountCents) + extraCredited;
  notify(db, user.id, 'wallet', 'Gift card redeemed', money(creditedCents) + ' was added to your wallet.', '/wallet');
  audit(db, { actorUserId: user.id, action: 'gift_card_redeemed', targetType: 'gift_card', targetId: card.id, after: { amountCents: card.amountCents, creditedCents, transactionId: tx.id, uses: card.redemptions.length, maxRedemptions: card.maxRedemptions } });
  return { card, transaction: tx, creditedCents };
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
  // A refunded or disabled card never pays out, so nothing would ever release the money.
  const status = giftCardStatus(card);
  if (status !== 'active') return { error: 'This card is ' + status.replace('_', ' ') + '. Extra value can only be added to an active card.' };
  const extra = requested - order.tokens;
  // No override may manufacture money: the extra Tokens are backed from business funds now.
  // The card pays only its latest extra, so only the change is set aside (or given back).
  const economy = require('./economy'), key = 'giftcard:' + card.id;
  const want = require('./finance').backingOf(db, extra), have = Math.max(0, economy.reservedLeft(db, key));
  if (want > have) {
    const held = economy.reserve(db, { key, amountCents: want - have, from: 'business', actorUserId: actor.id, reason: 'Extra gift card value: ' + r });
    if (held.error) return { error: 'Adding ' + money(extra) + ' costs $' + ((want - have) / 100).toFixed(2) + ' more of business money. ' + held.error };
  } else if (want < have) economy.release(db, key, { actorUserId: actor.id, reason: 'Extra gift card value lowered: ' + r, amountCents: have - want });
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
    // Staff cards give back what was set aside; a paid card gives back its extra value (its own
    // purchase money stays in the card's backing).
    if (!(card.inventory && !card.activatedAt)) require('./economy').release(db, 'giftcard:' + card.id, { actorUserId: admin.id, reason: 'Gift card disabled' });
  } else {
    if (!card.disabledAt) return { error: 'Gift card is already active.' };
    if (card.refundedAt) return { error: 'A refunded gift card cannot be enabled again.' };
    if (!card.paid && !(card.inventory && !card.activatedAt)) {
      const left = (Number(card.maxRedemptions || 1) - (card.redemptions || []).length) * Number(card.amountCents || 0);
      const from = require('./roles').isOwner(admin) ? 'business' : 'staff:' + admin.id;
      if (from !== 'business' && left > 0) { const problem = staffLimitProblem(db, admin, left); if (problem) return { error: problem }; }
      const held = left > 0 ? require('./economy').reserve(db, { key: 'giftcard:' + card.id, amountCents: left, from, actorUserId: admin.id, reason: 'Gift card enabled again' }) : { ok: true };
      if (held.error) return { error: 'The card needs funding again first. ' + held.error };
    }
    if (card.paid && Number(card.extraCents) > 0 && !(card.redemptions || []).length) {
      const left = require('./finance').backingOf(db, Number(card.extraCents)) - Math.max(0, require('./economy').reservedLeft(db, 'giftcard:' + card.id));
      const held = left > 0 ? require('./economy').reserve(db, { key: 'giftcard:' + card.id, amountCents: left, from: 'business', actorUserId: admin.id, reason: 'Paid gift card enabled again (extra value)', settles: true }) /* a card the buyer already paid for (wind-down) */ : { ok: true };
      if (held.error) return { error: 'The card\'s extra value needs funding again first. ' + held.error };
    }
    card.disabledAt = null;
    card.disabledByUserId = null;
    card.disabledReason = null;
  }
  // The reason is kept on the row itself (Owner window search) with what is now set aside (audit review, October 2026).
  audit(db, { actorUserId: admin.id, action: disabled ? 'gift_card_disabled' : 'gift_card_enabled', targetType: 'gift_card', targetId: card.id, after: { reason: cleanReason || null, reservedCents: Math.max(0, require('./economy').reservedLeft(db, 'giftcard:' + card.id)) }, reason: cleanReason || null });
  return { card };
}

// ---------------- reseller inventory (for example Kinguin) ----------------
// A reseller batch is a set of codes made for a store that sells them to players. The codes
// carry NO value while they sit in inventory: they cannot be redeemed and nothing is owed.
// When the reseller reports sales and pays TokenBlox, the owner activates that many codes;
// each activated code is then backed from available business funds (set aside as
// reserved:giftcard:<id>), like any other gift card. Codes are stored only as a keyed hash
// plus an encrypted copy for the owner's export. No reseller API is connected.
const MAX_RESELLER_BATCH = 500;
function ownerOnly(actor) { return require('./roles').isOwner(actor) ? '' : 'Only the owner can manage reseller gift cards.'; }
function createResellerBatch(db, owner, input = {}) {
  const no = ownerOnly(owner); if (no) return { error: no };
  const amountCents = Math.round(Number(input.amountTokens || 0) * 100);
  const quantity = Math.floor(Number(input.quantity || 0));
  const reseller = String(input.reseller || '').trim().slice(0, 40);
  if (!Number.isInteger(amountCents) || amountCents < 100 || amountCents > MAX_AMOUNT_CENTS) return { error: 'Reseller cards are 1 to ' + money(MAX_AMOUNT_CENTS) + ' Tokens.' };
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_RESELLER_BATCH) return { error: 'A reseller batch is 1 to ' + MAX_RESELLER_BATCH + ' codes.' };
  if (reseller.length < 2) return { error: 'Name the reseller (for example Kinguin).' };
  if (!encryptCode('TEST')) return { error: 'The ledger key is needed to store reseller codes safely.' };
  db.giftCards = Array.isArray(db.giftCards) ? db.giftCards : [];
  const batchId = id('gfb');
  for (let i = 0; i < quantity; i++) {
    let code = generateSecureCode();
    while (findGiftCard(db, code)) code = generateSecureCode();
    db.giftCards.push({ id: id('gft'), inventory: true, reseller, batchId, codeHash: hashCode(code), codeEnc: encryptCode(code), last4: normalizeCode(code).slice(-4), amountCents, maxRedemptions: 1, redemptions: [], label: String(input.label || reseller + ' batch').trim().slice(0, 80), expiresAt: null, disabledAt: null, activatedAt: null, createdByUserId: owner.id, createdAt: now() });
  }
  audit(db, { actorUserId: owner.id, action: 'gift_card_reseller_batch_created', targetType: 'gift_card_batch', targetId: batchId, after: { reseller, quantity, amountCents } });
  return { batchId, quantity };
}
function batchCards(db, batchId) { return (db.giftCards || []).filter((c) => c.batchId === batchId && c.inventory); }
function resellerBatches(db, nowMs = Date.now()) {
  const map = new Map();
  for (const c of (db.giftCards || []).filter((x) => x.inventory)) {
    const b = map.get(c.batchId) || { batchId: c.batchId, reseller: c.reseller, label: c.label, amountCents: c.amountCents, createdAt: c.createdAt, counts: {}, total: 0, exportedAt: null };
    const st = giftCardStatus(c, nowMs);
    b.counts[st] = (b.counts[st] || 0) + 1; b.total++;
    if (c.exportedAt && (!b.exportedAt || c.exportedAt > b.exportedAt)) b.exportedAt = c.exportedAt;
    map.set(c.batchId, b);
  }
  return [...map.values()].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}
// The reseller sold `count` codes and paid TokenBlox: activate that many (oldest first), each
// backed from available business funds. saleRef is the reseller's statement or payout id.
function activateResellerCards(db, owner, batchId, count, saleRef = '') {
  const no = ownerOnly(owner); if (no) return { error: no };
  const n = Math.floor(Number(count));
  const ref = String(saleRef || '').trim().slice(0, 120);
  if (ref.length < 3) return { error: 'Enter the reseller sale or payout reference.' };
  const waiting = batchCards(db, batchId).filter((c) => !c.activatedAt && !c.disabledAt);
  if (!Number.isInteger(n) || n < 1 || n > waiting.length) return { error: 'You can activate 1 to ' + waiting.length + ' codes from this batch.' };
  const total = waiting.slice(0, n).reduce((sum, c) => sum + c.amountCents, 0);
  // Checked per card (each rounds its own reserve up), so every code in the request is backed.
  const problem = require('./economy').fundingProblemEach(db, waiting.slice(0, n).map((c) => c.amountCents));
  if (problem) return { error: 'Activated codes must be backed first. ' + problem };
  const done = [];
  for (const c of waiting.slice(0, n)) {
    const held = require('./economy').reserve(db, { key: 'giftcard:' + c.id, amountCents: c.amountCents, from: 'business', actorUserId: owner.id, reason: 'Reseller gift card sold (' + ref + ')' });
    if (held.error) {
      // All or nothing: codes activated so far go back to inventory and their money is released.
      for (const d of done) { require('./economy').release(db, 'giftcard:' + d.id, { actorUserId: owner.id, reason: 'Reseller activation not completed' }); d.activatedAt = null; delete d.saleRef; delete d.fundedFrom; }
      return { error: held.error };
    }
    c.activatedAt = now(); c.saleRef = ref; c.fundedFrom = 'business';
    done.push(c);
  }
  audit(db, { actorUserId: owner.id, action: 'gift_card_reseller_activated', targetType: 'gift_card_batch', targetId: batchId, after: { count: n, totalCents: total, saleRef: ref } });
  return { activated: n, totalCents: total };
}
// CSV of a batch's codes for uploading to the reseller. Owner only; every export is audited.
function exportResellerBatch(db, owner, batchId) {
  const no = ownerOnly(owner); if (no) return { error: no };
  const cards = batchCards(db, batchId);
  if (!cards.length) return { error: 'Batch not found.' };
  const at = now();
  const cell = (v) => { const t = String(v ?? ''); return /^[=+\-@]/.test(t) ? "'" + t : t; };
  const rows = [['code', 'tokens', 'status', 'card_id'].join(',')];
  for (const c of cards) { rows.push([cell(decryptCode(c.codeEnc) || ''), (c.amountCents / 100).toFixed(2), giftCardStatus(c), c.id].join(',')); c.exportedAt = at; c.exportCount = Number(c.exportCount || 0) + 1; }
  audit(db, { actorUserId: owner.id, action: 'gift_card_reseller_exported', targetType: 'gift_card_batch', targetId: batchId, after: { count: cards.length } });
  return { csv: rows.join('\n') + '\n', count: cards.length };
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
  return { count: cards.length, active: cards.filter((card) => giftCardStatus(card, nowMs) === 'active').length, inventory: cards.filter((card) => giftCardStatus(card, nowMs) === 'inventory').length, redemptions, redeemedCents, outstandingCents };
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
  codeOf,
  sealPlainCodes,
  giftCardStatus,
  findGiftCard,
  createGiftCards,
  redeemGiftCard,
  setGiftCardDisabled,
  giftCardTotals,
  releaseExpired,
  MAX_RESELLER_BATCH,
  createResellerBatch,
  resellerBatches,
  activateResellerCards,
  exportResellerBatch
};
