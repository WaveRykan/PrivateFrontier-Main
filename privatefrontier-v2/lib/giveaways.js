// Giveaways: staff put up a prize, players enter (on the website or with the Discord button),
// and winners are drawn automatically when the giveaway ends (or when staff end it early). A
// giveaway can be VIP only, which is one of the VIP perks. Every prize is secured before the
// giveaway opens: Real Tokens and Real Money are set aside from business funds (or the
// creator's funded staff budget for Tokens), gift cards reserve real codes from the store,
// and Bonus Tokens are promotional (separate ledger, never cash). Whatever is not won goes back.
const crypto = require('crypto');
const { id, now, money, audit, notify } = require('./store');
const shop = require('./shop');

const MAX_WINNERS = 10;
const MAX_CARDS_PER_WINNER = 5;

// Prize types. Real Tokens is the original giveaway and stays on by default; the owner
// switches the others on (Admin: Giveaways → Prize types). Real Money can only be on while
// real money is active, and Bonus Tokens only once the separate Bonus ledger exists.
const PRIZE_TYPES = ['tokens', 'bonus', 'cash', 'giftcard'];
const PRIZE_LABEL = { tokens: 'Real Tokens', bonus: 'Bonus Tokens', cash: 'Real Money (USD)', giftcard: 'Gift Card' };
const DEFAULT_SWITCHES = { tokens: true, bonus: false, cash: false, giftcard: false };
// Prize types whose entry checks the player's verified location: on the website from the
// request; from Discord from what recent website visits verified (location.checkStored), never
// the bot's own address. When that is missing or too old, the player completes the entry on
// the website (owner decision 3, final).
const LOCATION_CHECKED = new Set(['cash', 'giftcard']);
const typeOf = (g) => (PRIZE_TYPES.includes(g?.prizeType) ? g.prizeType : 'tokens');
const bonusReady = () => { try { return typeof require('./promo').credit === 'function'; } catch { return false; } };
const realMoneyOn = (db) => { try { return require('./financeAdmin').realMoneyActive(db); } catch { return false; } };
function savedSwitches(db) { return { ...DEFAULT_SWITCHES, ...((db.settings && db.settings.giveaways && db.settings.giveaways.prizeTypes) || {}) }; }
// What staff can actually pick right now (a saved ON switch still needs its system).
function prizeTypes(db) {
  const s = savedSwitches(db);
  return { tokens: s.tokens !== false, bonus: Boolean(s.bonus) && bonusReady(), cash: Boolean(s.cash) && realMoneyOn(db), giftcard: Boolean(s.giftcard) };
}
function setPrizeTypes(db, owner, input) {
  if (!require('./roles').isOwner(owner)) return { error: 'Only the owner can change giveaway prize types.' };
  const before = savedSwitches(db), after = {};
  for (const k of PRIZE_TYPES) after[k] = input[k] === true || input[k] === '1' || input[k] === 'on';
  if (after.cash && !realMoneyOn(db)) return { error: 'Real-Money giveaways can only be switched on while real money is on (Admin → Finance).' };
  if (after.bonus && !bonusReady()) return { error: 'Bonus Token giveaways arrive together with Bonus Tokens.' };
  db.settings.giveaways = { ...(db.settings.giveaways || {}), prizeTypes: after };
  audit(db, { actorUserId: owner.id, action: 'giveaway_prize_types_updated', targetType: 'platform', targetId: 'giveaways', before, after });
  return { ok: true, prizeTypes: after };
}
// "25 Tokens", "$25.00", "Amazon $25 gift card ×2" …
function prizeText(g) {
  const t = typeOf(g);
  if (t === 'cash') return '$' + (g.prizeCents / 100).toFixed(2);
  if (t === 'giftcard') return (g.giftCardName || 'Gift card') + ((g.cardsPerWinner || 1) > 1 ? ' ×' + g.cardsPerWinner : '');
  if (t === 'bonus') return money(g.prizeCents).replace(/Tokens?/, 'Bonus Tokens');
  return money(g.prizeCents);
}
function valueText(g) { return typeOf(g) === 'tokens' || typeOf(g) === 'bonus' ? prizeText(g) : '$' + (g.prizeCents / 100).toFixed(2); }

function create(db, staff, { title, description = '', prizeType = 'tokens', prizeTokens, prizeUsd, giftCardId, cardsPerWinner = 1, winners = 1, vipOnly = true, minutes = 60, reason = '' } = {}) {
  const roles = require('./roles'), economy = require('./economy');
  const owner = roles.isOwner(staff);
  const type = PRIZE_TYPES.includes(String(prizeType)) ? String(prizeType) : 'tokens';
  if (!prizeTypes(db)[type]) return { error: PRIZE_LABEL[type] + ' giveaways are switched off.' };
  // The emergency pause stops every new giveaway, also the ones that set no money aside (Bonus
  // Tokens, stocked gift cards); running giveaways still draw and pay.
  if (require('./financeAdmin').settings(db).emergencyPause) return { error: 'The emergency pause is on, so no new giveaway can start until it ends.' };
  if (require('./financeAdmin').windDownOn(db)) return { error: require('./financeAdmin').WIND_DOWN };
  if (type !== 'tokens' && !owner) return { error: 'Only the owner can create ' + PRIZE_LABEL[type] + ' giveaways.' };
  const cleanTitle = String(title || '').trim().slice(0, 60);
  const cleanDescription = String(description || '').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').trim().slice(0, 300);
  const winnerCount = Math.floor(Number(winners));
  const mins = Math.floor(Number(minutes));
  if (cleanTitle.length < 3) return { error: 'Give the giveaway a title of at least 3 characters.' };
  if (!Number.isInteger(winnerCount) || winnerCount < 1 || winnerCount > MAX_WINNERS) return { error: 'Choose 1 to ' + MAX_WINNERS + ' winners.' };
  if (!Number.isInteger(mins) || mins < 5 || mins > 60 * 24 * 14) return { error: 'A giveaway runs between 5 minutes and 14 days.' };
  const g = {
    id: id('gvw'), title: cleanTitle, description: cleanDescription, prizeType: type, prizeCents: 0, winnerCount, vipOnly: vipOnly !== false,
    status: 'open', entrantIds: [], winnerIds: [], createdByUserId: staff.id, createdAt: now(),
    endsAt: new Date(Date.now() + mins * 60000).toISOString(), endedAt: null, endedByUserId: null
  };
  if (type === 'tokens' || type === 'bonus' || type === 'cash') {
    const cents = Math.round(Number(type === 'cash' ? prizeUsd : prizeTokens) * 100);
    if (type === 'cash' && (!Number.isSafeInteger(cents) || cents < 100 || cents > 1000000)) return { error: 'The Real Money prize per winner must be between $1 and $10,000.' };
    if (type !== 'cash' && (!Number.isFinite(cents) || cents < 50 || cents > 10000000)) return { error: 'The prize per winner must be between 0.5 and 100,000 Tokens.' };
    g.prizeCents = cents;
  }
  if (type === 'tokens') {
    const over = require('./security').staffMintCheck(db, staff, g.prizeCents * winnerCount, 'giveaway');
    if (over) return { error: over };
    const from = owner ? 'business' : 'staff:' + staff.id;
    const held = economy.reserve(db, { key: 'giveaway:' + g.id, amountCents: g.prizeCents * winnerCount, from, actorUserId: staff.id, reason: 'Giveaway: ' + cleanTitle });
    if (held.error) return { error: 'The prize must be funded first. ' + held.error };
    g.fundedFrom = from; g.fundedCents = g.prizeCents * winnerCount;
  } else if (type === 'cash') {
    // Real Money: the full amount is set aside from business funds before the giveaway opens.
    const held = economy.reserve(db, { key: 'giveaway:' + g.id, amountCents: g.prizeCents * winnerCount, from: 'business', actorUserId: staff.id, reason: 'Real-Money giveaway: ' + cleanTitle });
    if (held.error) return { error: 'The prize must be funded first. ' + held.error };
    g.prizeCurrency = 'USD'; g.fundedFrom = 'business'; g.fundedCents = g.prizeCents * winnerCount;
  } else if (type === 'bonus') {
    const cap = require('./promo').promiseProblem(db, g.prizeCents * winnerCount);
    if (cap) return { error: cap };
    g.promoCommittedCents = g.prizeCents * winnerCount;
  } else if (type === 'giftcard') {
    const per = Math.floor(Number(cardsPerWinner));
    if (!Number.isInteger(per) || per < 1 || per > MAX_CARDS_PER_WINNER) return { error: 'Choose 1 to ' + MAX_CARDS_PER_WINNER + ' gift cards per winner.' };
    const gs = require('./giftshop');
    const held = gs.reserveCodes(db, String(giftCardId || ''), per * winnerCount, 'giveaway:' + g.id, staff);
    if (held.error) return { error: held.error };
    g.giftCardId = held.card.id; g.giftCardName = held.card.name; g.giftCardBrand = held.card.brand; g.cardsPerWinner = per;
    g.prizeCents = held.card.priceCents * per; // value per winner (1 Token = $1)
  }
  db.giveaways.push(g);
  audit(db, { actorUserId: staff.id, action: 'giveaway_created', targetType: 'giveaway', targetId: g.id, after: { title: g.title, prizeType: type, prizeCents: g.prizeCents, winnerCount, vipOnly: g.vipOnly, endsAt: g.endsAt, giftCardId: g.giftCardId || null, cardsPerWinner: g.cardsPerWinner || null }, reason: String(reason || '').trim().slice(0, 300) });
  for (const u of db.users || []) {
    if (u.bannedAt || u.isAdmin) continue;
    if (g.vipOnly && !shop.isVip(u)) continue;
    notify(db, u.id, 'announcement', 'New giveaway: ' + g.title, prizeText(g) + (winnerCount > 1 ? ' for each of ' + winnerCount + ' winners' : '') + '. Enter before it ends.', '/giveaways');
  }
  return { giveaway: g };
}

// Why a player cannot enter, as { code, message } (code is used by the Discord replies).
function entryProblem(user, g, nowMs = Date.now()) {
  if (!g || g.deletedAt) return { code: 'missing', message: 'Giveaway not found.' };
  if (g.status === 'cancelled') return { code: 'cancelled', message: 'This giveaway was cancelled.' };
  if (g.status !== 'open' || nowMs >= Date.parse(g.endsAt)) return { code: 'ended', message: 'This giveaway has ended.' };
  if (!user || user.bannedAt || ['restricted', 'suspended'].includes(String(user.accountStanding || 'good'))) return { code: 'restricted', message: 'Your account cannot enter giveaways right now.' };
  if (user.isAdmin) return { code: 'staff', message: 'Staff cannot enter giveaways.' };
  if (g.vipOnly && !shop.isVip(user, nowMs)) return { code: 'vip', message: 'This giveaway is for VIP members.' };
  if (g.entrantIds.includes(user.id)) return { code: 'already', message: 'You are already entered.' };
  return null;
}
function canEnter(user, g, nowMs = Date.now()) { return entryProblem(user, g, nowMs)?.message || ''; }
// Owner decision (October 2026): the conditions are checked again when the giveaway ends, and
// entrants who no longer meet them are left out before the random draw. A Roblox account is
// required whenever Roblox linking is switched on (the same rule as every website action).
const robloxRequired = () => { try { return require('./connections').configured('roblox'); } catch { return false; } };
function drawProblem(user, g, nowMs = Date.now(), db = null) {
  if (!user || user.bannedAt || ['restricted', 'suspended'].includes(String(user.accountStanding || 'good'))) return 'restricted';
  if (user.isAdmin) return 'staff';
  if (g.vipOnly && !shop.isVip(user, nowMs)) return 'vip';
  if (robloxRequired() && !user.connections?.roblox?.connected) return 'roblox';
  // Real Money: the winner's country of residence must still allow Real-Money giveaways when the
  // draw runs, in case the country rules changed after they entered (policy review, October 2026).
  if (db && typeOf(g) === 'cash' && !require('./sandbox').on()) { const c = require('./countries'), home = c.residence(user); if (!home || !c.allowed(db, home, 'giveaway_cash')) return 'country'; }
  return '';
}
// What every entrant is told before entering (website card, Discord announcement and reply).
function drawRuleText(g) {
  const need = [g.vipOnly ? 'an active VIP membership' : '', robloxRequired() ? 'a linked Roblox account' : '', typeOf(g) === 'cash' ? 'Real-Money giveaways still allowed in your country of residence' : '', 'an account that is not restricted, suspended or banned'].filter(Boolean);
  return 'Checked again when the giveaway ends: ' + need.join(', ').replace(/, ([^,]*)$/, ' and $1') + '. Entrants who no longer qualify are left out before the random draw.';
}

// via 'website' (with the request, for location checks) or 'discord' (the authenticated Discord
// user; location from what the player's recent website visits verified). Both add the entry
// here, to the same list, once.
function enter(db, user, g, { via = 'website', req = null, nowMs = Date.now() } = {}) {
  const problem = entryProblem(user, g, nowMs);
  if (problem) return { error: problem.message, code: problem.code, vip: problem.code === 'vip' };
  const t = typeOf(g);
  if (LOCATION_CHECKED.has(t)) {
    if (t === 'cash' && !realMoneyOn(db)) return { error: 'Real-Money giveaways are not available right now.', code: 'closed' };
    const gs = require('./giftshop'), card = t === 'giftcard' ? gs.cardById(db, g.giftCardId) : null;
    if (t === 'giftcard' && !card) return { error: 'This gift card is no longer available.', code: 'closed' };
    // Does this entry need a country at all? Real Money always (sandbox test money skips country
    // rules, as on the website); a gift card only when it is limited to some countries.
    const needsCountry = t === 'cash' ? !require('./sandbox').on() : gs.restricted(db, card);
    // From Discord: only a location TokenBlox verified on the player's own recent visits counts.
    const stored = via === 'website' || !needsCountry ? null : require('./location').checkStored(user, nowMs);
    if (stored && stored.status !== 'verified') return { error: 'Complete this entry on TokenBlox: we need to confirm your location on the website first.', code: 'website', reason: stored.reason };
    const block = t === 'cash'
      ? require('./countries').blockMessage(db, req, user, 'giveaway_cash', stored ? { storedCountry: stored.country } : {})
      : needsCountry ? gs.regionBlock(db, user, card, req, stored) : '';
    if (block) return { error: block, code: 'country' };
  }
  g.entrantIds.push(user.id);
  audit(db, { actorUserId: user.id, action: 'giveaway_entered', targetType: 'giveaway', targetId: g.id, meta: { via } });
  return { ok: true };
}

// Pays one winner. Returns '' when paid, or why it could not be paid.
function payWinner(db, g, uid, actor) {
  const economy = require('./economy'), t = typeOf(g);
  try {
    if (t === 'tokens') {
      const paid = economy.payFromReserve(db, 'giveaway:' + g.id, { userId: uid, amountCents: g.prizeCents, type: 'giveaway_prize', fundingRef: 'giveaway:' + g.id, idemKey: 'giveaway:' + g.id + ':' + uid, note: 'Giveaway: ' + g.title, actorUserId: actor?.id || null, ledgerRefs: { giveawayId: g.id } });
      return paid.error || '';
    }
    if (t === 'cash') {
      if (economy.reservedLeft(db, 'giveaway:' + g.id) < g.prizeCents) return 'Not enough is set aside for this prize.';
      require('./journal').post(db, { kind: 'giveaway_cash', idemKey: 'giveaway:' + g.id + ':' + uid + ':cash', refs: { giveawayId: g.id, userId: uid }, note: 'Giveaway: ' + g.title, actorUserId: actor?.id || null, lines: [{ account: 'reserved:giveaway:' + g.id, currency: 'USD', amount: g.prizeCents }, { account: 'player:' + uid + ':cash:hold', currency: 'USD', amount: -g.prizeCents }] });
      const f = db.finance = db.finance || {}; f.cashHolds = Array.isArray(f.cashHolds) ? f.cashHolds : [];
      const days = require('./financeAdmin').settings(db).winnerHoldDays;
      f.cashHolds.push({ id: id('chold'), userId: uid, amountCents: g.prizeCents, giveawayId: g.id, reason: 'Giveaway prize', releaseAt: new Date(Date.now() + days * 86400000).toISOString(), releasedAt: null, review: false });
      return '';
    }
    if (t === 'bonus') {
      const r = require('./promo').credit(db, { userId: uid, amountCents: g.prizeCents, type: 'giveaway_prize', source: { kind: 'giveaway', id: g.id }, idemKey: 'giveaway:' + g.id + ':' + uid, actorUserId: actor?.id || null, note: 'Giveaway: ' + g.title });
      return r.error || '';
    }
    if (t === 'giftcard') {
      const gs = require('./giftshop');
      for (let slot = 0; slot < (g.cardsPerWinner || 1); slot++) {
        const r = gs.giveReservedCode(db, 'giveaway:' + g.id, uid, { giveawayId: g.id, slot, title: g.title });
        if (r.error) return r.error;
      }
      return '';
    }
  } catch (err) { return err.code === 'DUPLICATE' ? '' : String(err.message || err); }
  return 'Unknown prize type.';
}
function wonText(g) {
  const t = typeOf(g);
  if (t === 'cash') return prizeText(g) + ' from "' + g.title + '" was added to your Real Money (on hold for a few days like other winnings).';
  if (t === 'giftcard') return 'Your ' + prizeText(g) + ' from "' + g.title + '" is in My gift cards. Reveal the code when you need it.';
  if (t === 'bonus') return prizeText(g) + ' from "' + g.title + '" were added to your Bonus Tokens (promotional, cannot be withdrawn).';
  return money(g.prizeCents) + ' from "' + g.title + '" was added to your balance.';
}
function releaseLeftover(db, g, actor, reason) {
  const t = typeOf(g);
  if (t === 'giftcard') return require('./giftshop').releaseCodes(db, 'giveaway:' + g.id, actor);
  if (t === 'tokens' || t === 'cash') return require('./economy').release(db, 'giveaway:' + g.id, { actorUserId: actor?.id || null, reason });
  return { ok: true };
}

// Fair draw: a cryptographic shuffle of the entrants who are still allowed to win.
function draw(db, g, actor = null) {
  if (g.status !== 'open') return { error: 'This giveaway is already finished.' };
  const users = new Map((db.users || []).map((u) => [u.id, u]));
  // Entrants who no longer meet the conditions (VIP lapsed, Roblox unlinked, banned, restricted,
  // suspended or made staff since they entered) are left out before the shuffle.
  const nowMs = Date.now(), excluded = {};
  const pool = g.entrantIds.filter((uid) => { const why = drawProblem(users.get(uid), g, nowMs, db); if (why) excluded[uid] = why; return !why; });
  for (let i = pool.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [pool[i], pool[j]] = [pool[j], pool[i]]; }
  g.winnerIds = pool.slice(0, g.winnerCount);
  g.status = 'ended'; g.endedAt = now(); g.endedByUserId = actor?.id || null;
  const href = typeOf(g) === 'giftcard' ? '/gift-cards/mine' : typeOf(g) === 'cash' ? '/wallet' : '/giveaways';
  for (const uid of g.winnerIds) {
    const problem = payWinner(db, g, uid, actor);
    if (problem) {
      g.unpaidWinnerIds = [...(g.unpaidWinnerIds || []), uid];
      require('./security').logEvent(db, { type: 'prize_unfunded', severity: 'high', detail: 'Giveaway "' + g.title + '": a winner was not paid (' + problem + ').' });
      notify(db, uid, 'giveaway_won', 'You won a giveaway!', 'Your ' + prizeText(g) + ' prize from "' + g.title + '" is waiting: TokenBlox will deliver it.', '/giveaways');
      continue;
    }
    notify(db, uid, 'giveaway_won', 'You won a giveaway!', wonText(g), href);
  }
  const leftOut = { vip: 'your VIP membership had ended', roblox: 'your Roblox account was no longer linked', restricted: 'your account could not take part', staff: 'staff cannot win giveaways', country: 'Real-Money giveaways were no longer available in your country' };
  for (const uid of g.entrantIds.filter((x) => !g.winnerIds.includes(x))) notify(db, uid, 'announcement', 'Giveaway ended', '"' + g.title + '" has ended. ' + (excluded[uid] ? 'You were not in the draw because ' + leftOut[excluded[uid]] + ' when it ended.' : 'Better luck next time!'), '/giveaways');
  if (Object.keys(excluded).length) g.drawExcluded = Object.entries(excluded).map(([userId, reason]) => ({ userId, reason }));
  releaseLeftover(db, g, actor, 'Giveaway ended: prize not won');
  audit(db, { actorUserId: actor?.id || null, action: 'giveaway_drawn', targetType: 'giveaway', targetId: g.id, after: { winnerIds: g.winnerIds, entrants: g.entrantIds.length, excluded: Object.keys(excluded).length, prizeType: typeOf(g), prizeCents: g.prizeCents } });
  return { ok: true, winnerIds: g.winnerIds };
}

// Owner: pays giveaway winners that could not be paid because nothing had been set aside.
function payUnpaid(db, g, actor) {
  const list = (g.unpaidWinnerIds || []).filter((uid) => !(g.latePaidIds || []).includes(uid));
  if (!list.length) return { error: 'No unpaid winners.' };
  if (typeOf(g) !== 'tokens') return { error: 'Only Real Token prizes can be funded late. Contact the owner about this prize.' };
  if (!require('./roles').isOwner(actor)) return { error: 'Only the owner can fund old prizes.' };
  const economy = require('./economy');
  const key = 'giveaway:' + g.id + ':late';
  const r = economy.reserve(db, { key, amountCents: g.prizeCents * list.length, from: 'business', actorUserId: actor.id, reason: 'Unpaid giveaway prizes: ' + g.title, settles: true });
  if (r.error) return r;
  const paidUserIds = [];
  for (const uid of list) {
    const paid = economy.payFromReserve(db, key, { userId: uid, amountCents: g.prizeCents, type: 'giveaway_prize', fundingRef: 'giveaway:' + g.id, idemKey: 'giveaway:' + g.id + ':' + uid, note: 'Giveaway: ' + g.title, actorUserId: actor.id, ledgerRefs: { giveawayId: g.id } });
    if (paid.ok) { paidUserIds.push(uid); g.latePaidIds = [...(g.latePaidIds || []), uid]; notify(db, uid, 'giveaway_won', 'Giveaway prize paid', money(g.prizeCents) + ' from "' + g.title + '" was added.', '/wallet'); }
  }
  // The owner spent business funds: one audit row, not only journal and ledger entries (audit review, October 2026).
  audit(db, { actorUserId: actor.id, action: 'giveaway_unpaid_paid', targetType: 'giveaway', targetId: g.id, after: { paidUserIds, prizeCents: g.prizeCents, totalCents: g.prizeCents * paidUserIds.length } });
  economy.release(db, key, { actorUserId: actor.id, reason: 'Unpaid giveaway prizes settled' });
  return { ok: true };
}

function cancel(db, g, actor) {
  if (g.status !== 'open') return { error: 'This giveaway is already finished.' };
  g.status = 'cancelled'; g.endedAt = now(); g.endedByUserId = actor.id;
  releaseLeftover(db, g, actor, 'Giveaway cancelled');
  audit(db, { actorUserId: actor.id, action: 'giveaway_cancelled', targetType: 'giveaway', targetId: g.id });
  for (const uid of g.entrantIds) notify(db, uid, 'announcement', 'Giveaway cancelled', '"' + g.title + '" was cancelled by staff.', '/giveaways');
  return { ok: true };
}

// Runs from the server's 5-second loop: draws every giveaway whose time is up.
function syncGiveaways(db, nowMs = Date.now()) {
  let changed = false;
  for (const g of db.giveaways || []) if (g.status === 'open' && nowMs >= Date.parse(g.endsAt)) { draw(db, g, null); changed = true; }
  return changed;
}

module.exports = { bonusReady, MAX_WINNERS, MAX_CARDS_PER_WINNER, PRIZE_TYPES, PRIZE_LABEL, LOCATION_CHECKED, typeOf, prizeTypes, savedSwitches, setPrizeTypes, prizeText, valueText, create, entryProblem, canEnter, drawProblem, drawRuleText, enter, draw, cancel, payUnpaid, syncGiveaways };
