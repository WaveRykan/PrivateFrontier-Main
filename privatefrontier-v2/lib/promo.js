// Bonus Tokens: the separate promotional ledger (owner decisions 11a–g, docs/discord/PROGRESS.md).
//
// Bonus Tokens are promotional value given in Bonus-prize giveaways and tournaments (owner only)
// or by an owner adjustment. They live in their own ledger (db.promoLedger), are never added to
// the Token or Real Money totals, are never backed, never withdrawn, never cashed out and never
// transferred. They can only buy what the owner allows (cosmetics, stickers, profile tools),
// only while the global switch is on and the player is not switched off, and only when the
// player picks "Pay with Bonus Tokens" (never mixed with other balances, never silently).
// The existing frozen legacy "promo" Tokens are a different thing and are not touched here.
const crypto = require('crypto');
const { id, now, audit, money } = require('./store');

const CATEGORIES = [['cosmetics', 'Cosmetics (avatars, borders, titles, backgrounds)'], ['stickers', 'Stickers'], ['tools', 'Profile tools']];
const CATEGORY_KEYS = CATEGORIES.map(([k]) => k);
const NAME = 'Bonus Tokens';
const LIMITS = 'promotional: they cannot be withdrawn, cashed out or transferred';

// ---------------- the owner's master switch ----------------
// Bonus Tokens as a customer feature (owner decision, October 2026), Admin → Finance → Players.
// Stored in settings.finance (committed to PostgreSQL with the other finance settings), default
// OFF. OFF hides Bonus Tokens from customer pages, refuses Bonus spending and refuses new Bonus
// prize promises; it never changes balances, the ledger, history or the restrictions, never
// converts Bonus Tokens into Tokens or Real Money, and prizes already promised (open giveaways,
// unfinished tournaments, unpaid prizes) are still paid and told truthfully. The owner keeps every
// management tool either way. Every change is audited.
function featureState(db) {
  const b = (db.settings && db.settings.finance && db.settings.finance.bonusTokens) || {};
  return { enabled: b.enabled === true, changedAt: b.changedAt || null, changedBy: b.changedBy || null, reason: b.reason || null };
}
function featureOn(db) { return featureState(db).enabled; }
function setFeature(db, owner, enabled, reason) {
  if (!require('./roles').isOwner(owner)) return { error: 'Only the owner can switch Bonus Tokens on or off.' };
  const why = cleanReason(reason);
  if (why.length < 5) return { error: 'Write a reason (5 characters or more).' };
  const before = featureState(db), on = enabled === true;
  if (before.enabled === on) return { error: 'Bonus Tokens are already ' + (on ? 'on' : 'off') + '.' };
  db.settings.finance = db.settings.finance || {};
  db.settings.finance.bonusTokens = { enabled: on, changedAt: now(), changedBy: owner.id, reason: why };
  log(db).push({ id: id('ppl'), at: db.settings.finance.bonusTokens.changedAt, byUserId: owner.id, scope: 'feature', before: { enabled: before.enabled }, after: { enabled: on }, reason: why });
  audit(db, { actorUserId: owner.id, action: 'bonus_tokens_' + (on ? 'switched_on' : 'switched_off'), targetType: 'platform', targetId: 'bonus_tokens', before: { enabled: before.enabled }, after: { enabled: on, holders: holders(db).length, heldCents: total(db), promisedCents: committedOpen(db) }, reason: why });
  return { ok: true, state: featureState(db) };
}
// Players holding Bonus Tokens now, largest first (for the owner).
function holders(db) { return [...balances(db).entries()].filter(([, c]) => c > 0).sort((a, b) => b[1] - a[1]).map(([userId, cents]) => ({ userId, cents })); }
// Bonus prizes already promised and not paid yet: they are kept even while the switch is off.
function openObligations(db) {
  const out = [];
  for (const g of db.giveaways || []) if (g.status === 'open' && g.prizeType === 'bonus' && !g.deletedAt) out.push({ kind: 'giveaway', id: g.id, title: g.title, cents: Number(g.promoCommittedCents || 0) });
  for (const t of db.tournaments || []) {
    if (t.prizeType === 'bonus' && !t.prizeAwardedAt && !['completed', 'cancelled'].includes(t.status)) out.push({ kind: 'tournament', id: t.id, title: t.title, cents: Number(t.promoCommittedCents || 0) });
    for (const x of t.unpaidPrizes || []) if (x.bonus && !x.paidAt) out.push({ kind: 'unpaid tournament prize', id: t.id, title: t.title, cents: Number(x.amountCents || 0), userId: x.userId });
  }
  return out;
}
// A new Bonus prize promise ('' = allowed): only while the switch is on, within the monthly cap.
function promiseProblem(db, cents) {
  if (!featureOn(db)) return 'Bonus Tokens are switched off (Admin → Finance → Players). Turn them on before promising Bonus Token prizes.';
  return capProblem(db, cents);
}

// ---------------- settings and switches ----------------
function settings(db) {
  const s = (db.settings && db.settings.finance && db.settings.finance.promotional) || {};
  const cats = {};
  for (const k of CATEGORY_KEYS) cats[k] = s.categories ? s.categories[k] !== false : true;
  return { spendingEnabled: s.spendingEnabled === true, categories: cats, monthlyCapCents: Math.max(0, Math.round(Number(s.monthlyCapCents) || 0)), changedAt: s.changedAt || null, changedBy: s.changedBy || null, reason: s.reason || null };
}
function log(db) { const f = require('./financeAdmin').ensure(db); f.promoPolicyLog = Array.isArray(f.promoPolicyLog) ? f.promoPolicyLog : []; return f.promoPolicyLog; }
const cleanReason = (r) => String(r || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 300);
// Owner only (the route also asks for a fresh two-step code). Every change is logged.
function saveSettings(db, owner, body) {
  if (!require('./roles').isOwner(owner)) return { error: 'Only the owner can change Bonus Token rules.' };
  const reason = cleanReason(body.reason);
  if (reason.length < 5) return { error: 'Write a reason (5 characters or more).' };
  const cap = body.monthlyCapTokens === undefined || body.monthlyCapTokens === '' ? 0 : Math.round(Number(body.monthlyCapTokens) * 100);
  if (!Number.isSafeInteger(cap) || cap < 0 || cap > 1e9) return { error: 'The monthly cap must be 0 (no cap) or a positive number of Tokens.' };
  const before = settings(db);
  const categories = {}; for (const k of CATEGORY_KEYS) categories[k] = body['cat_' + k] === '1';
  db.settings.finance = db.settings.finance || {};
  db.settings.finance.promotional = { spendingEnabled: body.spendingEnabled === '1', categories, monthlyCapCents: cap, changedAt: now(), changedBy: owner.id, reason };
  const after = settings(db);
  log(db).push({ id: id('ppl'), at: after.changedAt, byUserId: owner.id, scope: 'global', before: { spendingEnabled: before.spendingEnabled, categories: before.categories, monthlyCapCents: before.monthlyCapCents }, after: { spendingEnabled: after.spendingEnabled, categories: after.categories, monthlyCapCents: after.monthlyCapCents }, reason });
  audit(db, { actorUserId: owner.id, action: 'promo_policy_updated', targetType: 'platform', targetId: 'promotional', before, after, reason });
  return { ok: true };
}
const MODES = ['follow', 'enabled', 'disabled'];
function playerMode(user) { const m = user && user.promoSpending && user.promoSpending.mode; return MODES.includes(m) ? m : 'follow'; }
function setPlayerMode(db, owner, user, mode, reason) {
  if (!require('./roles').isOwner(owner)) return { error: 'Only the owner can change a player\'s Bonus Token spending.' };
  if (!user) return { error: 'Player not found.' };
  if (!MODES.includes(mode)) return { error: 'Choose Follow the global switch, Enabled or Disabled.' };
  const why = cleanReason(reason);
  if (why.length < 5) return { error: 'Write a reason (5 characters or more).' };
  const before = playerMode(user);
  user.promoSpending = { mode, changedAt: now(), changedBy: owner.id, reason: why };
  log(db).push({ id: id('ppl'), at: user.promoSpending.changedAt, byUserId: owner.id, scope: 'player', userId: user.id, before: { mode: before }, after: { mode }, reason: why });
  audit(db, { actorUserId: owner.id, action: 'promo_player_spending', targetType: 'user', targetId: user.id, before: { mode: before }, after: { mode }, reason: why });
  return { ok: true };
}
// What a sale is for, by its sku: cosmetics, stickers or tools. Anything else (VIP, gifts,
// gift cards, services, matches …) can never be paid with Bonus Tokens.
function categoryOf(sku, saleCategory = null) {
  if (saleCategory === 'gifts') return null; // gifts move value to another player: never Bonus
  const s = String(sku || '');
  if (s.startsWith('item:sticker:')) return 'stickers';
  if (/^item:(avatar|border|title|background):/.test(s)) return 'cosmetics';
  if (s.startsWith('tool:')) return 'tools';
  return null;
}
// Why the player cannot spend Bonus Tokens on this category right now ('' = allowed).
// The global switch overrides the player's own setting when it is off.
function spendBlock(db, user, category) {
  const s = settings(db);
  if (!featureOn(db)) return NAME + ' can\'t be used right now.';
  if (!category) return NAME + ' can\'t be used for this purchase.';
  if (!s.spendingEnabled) return NAME + ' can\'t be spent right now.';
  if (playerMode(user) === 'disabled') return NAME + ' spending is switched off on your account.';
  if (!s.categories[category]) return NAME + ' can\'t be used for ' + CATEGORIES.find(([k]) => k === category)[1].toLowerCase() + ' right now.';
  return '';
}

// ---------------- the ledger ----------------
function ledger(db) { if (!Array.isArray(db.promoLedger)) db.promoLedger = []; return db.promoLedger; }
const cache = new WeakMap(); // db → { length, balances }
function balances(db) {
  const list = ledger(db), c = cache.get(db);
  if (c && c.length === list.length && c.last === list[list.length - 1]) return c.balances;
  const map = new Map();
  for (const e of list) map.set(e.userId, (map.get(e.userId) || 0) + Number(e.amountCents || 0));
  cache.set(db, { length: list.length, last: list[list.length - 1], balances: map });
  return map;
}
function balance(db, userId) { return balances(db).get(userId) || 0; }
function total(db) { let s = 0; for (const v of balances(db).values()) s += v; return s; }
function sealOf(prev, e) {
  const key = require('./security').derivedKey('promo-ledger-v1');
  if (!key) return null;
  const out = {}; for (const k of Object.keys(e).filter((k) => k !== 'seal' && e[k] !== undefined).sort()) out[k] = e[k];
  return crypto.createHmac('sha256', key).update((prev || '') + '|' + JSON.stringify(out)).digest('hex').slice(0, 32);
}
function append(db, { userId, amountCents, type, source = null, idemKey = null, actorUserId = null, note = '', refs = {} }) {
  const amount = Number(amountCents);
  if (!Number.isSafeInteger(amount) || amount === 0 || Math.abs(amount) > 1e10) throw Object.assign(new Error('Bonus ledger refused an invalid amount.'), { code: 'INVALID' });
  if (!(db.users || []).some((u) => u.id === userId)) throw Object.assign(new Error('Bonus ledger refused an unknown player.'), { code: 'INVALID' });
  const list = ledger(db);
  if (idemKey && list.some((e) => e.idemKey === idemKey)) throw Object.assign(new Error('Already done: ' + idemKey), { code: 'DUPLICATE' });
  const before = balance(db, userId);
  if (before + amount < 0) throw Object.assign(new Error('Not enough ' + NAME + '.'), { code: 'INSUFFICIENT' });
  const e = { id: id('pbl'), userId, amountCents: amount, type: String(type), source, refs, idemKey: idemKey || undefined, actorUserId, note: String(note || '').slice(0, 200), balanceBeforeCents: before, balanceAfterCents: before + amount, createdAt: now(), sealV: 1 };
  const seal = sealOf(list.length ? list[list.length - 1].seal : '', e);
  if (seal) e.seal = seal;
  list.push(e);
  return e;
}
// Owner cap: total Bonus Tokens handed out in the last 30 days.
function issuedLast30(db, nowMs = Date.now()) { return ledger(db).filter((e) => e.amountCents > 0 && !['shop_refund', 'adjustment_reversal'].includes(e.type) && nowMs - Date.parse(e.createdAt) < 30 * 86400000).reduce((s, e) => s + e.amountCents, 0); }
// Bonus prizes already promised by open giveaways and unfinished tournaments (not paid yet).
function committedOpen(db) {
  let sum = 0;
  for (const g of db.giveaways || []) if (g.status === 'open' && g.prizeType === 'bonus') sum += Number(g.promoCommittedCents || 0);
  for (const t of db.tournaments || []) if (t.prizeType === 'bonus' && !t.prizeAwardedAt && !['completed', 'cancelled'].includes(t.status)) sum += Number(t.promoCommittedCents || 0);
  return sum;
}
// Checked when a Bonus prize is promised (never at payout, so a promise is always kept).
function capProblem(db, cents, nowMs = Date.now()) {
  const cap = settings(db).monthlyCapCents;
  if (!cap) return '';
  const used = issuedLast30(db, nowMs) + committedOpen(db);
  return used + Number(cents) > cap ? 'This would go over your monthly Bonus Token cap (' + money(cap) + ' per 30 days; ' + money(used) + ' already given or promised).' : '';
}
// Credits Bonus Tokens (giveaway / tournament prize, owner adjustment, refund). Returns
// { ok, entry } or { error }. A repeated idemKey is reported as already done, never paid twice.
function credit(db, { userId, amountCents, type, source, idemKey, actorUserId = null, note = '', checkCap = false }) {
  if (checkCap) { const p = capProblem(db, amountCents); if (p) return { error: p }; }
  try { return { ok: true, entry: append(db, { userId, amountCents: Math.abs(Math.round(amountCents)), type, source, idemKey, actorUserId, note }) }; }
  catch (err) { return err.code === 'DUPLICATE' ? { ok: true, duplicate: true } : { error: err.message }; }
}
function debit(db, { userId, amountCents, type, source, idemKey, actorUserId = null, note = '' }) {
  try { return { ok: true, entry: append(db, { userId, amountCents: -Math.abs(Math.round(amountCents)), type, source, idemKey, actorUserId, note }) }; }
  catch (err) { return err.code === 'DUPLICATE' ? { ok: true, duplicate: true } : { error: err.message, code: err.code }; }
}
function history(db, userId, limit = 100) { return ledger(db).filter((e) => e.userId === userId).slice(-limit).reverse(); }
// Seal chain check (integrity page): a changed, removed or reordered entry breaks the chain.
function integrityIssues(db) {
  const list = ledger(db), issues = [];
  if (!require('./security').derivedKey('promo-ledger-v1')) return issues;
  let prev = '';
  for (const e of list) {
    if (!e.seal) { prev = ''; continue; }
    if (sealOf(prev, e) !== e.seal) { issues.push({ key: 'promo_seal', severity: 'critical', text: 'Bonus Token ledger entry ' + e.id + ' does not match its seal (changed, removed or reordered).' }); break; }
    prev = e.seal;
  }
  const negative = [...balances(db)].filter(([, v]) => v < 0);
  if (negative.length) issues.push({ key: 'promo_negative', severity: 'critical', text: negative.length + ' player(s) have a negative Bonus Token balance.' });
  return issues;
}
// What a player sees in their wallet.
function walletView(db, user) {
  const bal = balance(db, user.id), s = settings(db);
  const allowed = CATEGORY_KEYS.filter((k) => !spendBlock(db, user, k));
  return { balanceCents: bal, spendableCents: allowed.length ? bal : 0, restrictedCents: allowed.length ? 0 : bal, allowed, globalOn: s.spendingEnabled, playerMode: playerMode(user), line: !bal ? '' : allowed.length ? 'Can buy: ' + allowed.map((k) => CATEGORIES.find(([x]) => x === k)[1]).join(', ') + '.' : spendBlock(db, user, 'cosmetics') };
}

module.exports = { featureState, featureOn, setFeature, holders, openObligations, promiseProblem, NAME, LIMITS, CATEGORIES, CATEGORY_KEYS, MODES, settings, saveSettings, playerMode, setPlayerMode, categoryOf, spendBlock, ledger, balance, total, credit, debit, capProblem, committedOpen, issuedLast30, history, integrityIssues, walletView, log };
