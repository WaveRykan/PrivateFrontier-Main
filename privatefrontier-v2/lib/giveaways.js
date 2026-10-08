// Giveaways: staff put up a Token prize, players enter, and winners are drawn automatically
// when the giveaway ends (or when staff end it early). A giveaway can be VIP only, which is
// one of the VIP perks. Prizes are paid through the ledger like everything else.
const crypto = require('crypto');
const { id, now, money, appendLedger, audit, notify } = require('./store');
const shop = require('./shop');

const MAX_WINNERS = 10;

function create(db, staff, { title, prizeTokens, winners = 1, vipOnly = true, minutes = 60 } = {}) {
  const cleanTitle = String(title || '').trim().slice(0, 60);
  const prizeCents = Math.round(Number(prizeTokens) * 100);
  const winnerCount = Math.floor(Number(winners));
  const mins = Math.floor(Number(minutes));
  if (cleanTitle.length < 3) return { error: 'Give the giveaway a title of at least 3 characters.' };
  if (!Number.isFinite(prizeCents) || prizeCents < 50 || prizeCents > 10000000) return { error: 'The prize per winner must be between 0.5 and 100,000 Tokens.' };
  if (!Number.isInteger(winnerCount) || winnerCount < 1 || winnerCount > MAX_WINNERS) return { error: 'Choose 1 to ' + MAX_WINNERS + ' winners.' };
  if (!Number.isInteger(mins) || mins < 5 || mins > 60 * 24 * 14) return { error: 'A giveaway runs between 5 minutes and 14 days.' };
  const g = {
    id: id('gvw'), title: cleanTitle, prizeCents, winnerCount, vipOnly: vipOnly !== false,
    status: 'open', entrantIds: [], winnerIds: [], createdByUserId: staff.id, createdAt: now(),
    endsAt: new Date(Date.now() + mins * 60000).toISOString(), endedAt: null, endedByUserId: null
  };
  db.giveaways.push(g);
  audit(db, { actorUserId: staff.id, action: 'giveaway_created', targetType: 'giveaway', targetId: g.id, after: { title: g.title, prizeCents, winnerCount, vipOnly: g.vipOnly, endsAt: g.endsAt } });
  for (const u of db.users || []) {
    if (u.bannedAt || u.isAdmin) continue;
    if (g.vipOnly && !shop.isVip(u)) continue;
    notify(db, u.id, 'announcement', 'New giveaway: ' + g.title, money(prizeCents) + (winnerCount > 1 ? ' for each of ' + winnerCount + ' winners' : '') + '. Enter before it ends.', '/giveaways');
  }
  return { giveaway: g };
}

function canEnter(user, g, nowMs = Date.now()) {
  if (!g || g.status !== 'open' || nowMs >= Date.parse(g.endsAt)) return 'This giveaway has ended.';
  if (!user || user.bannedAt || ['restricted', 'suspended'].includes(String(user.accountStanding || 'good'))) return 'Your account cannot enter giveaways right now.';
  if (user.isAdmin) return 'Staff cannot enter giveaways.';
  if (g.vipOnly && !shop.isVip(user, nowMs)) return 'This giveaway is for VIP members.';
  if (g.entrantIds.includes(user.id)) return 'You are already entered.';
  return '';
}

function enter(db, user, g) {
  const problem = canEnter(user, g);
  if (problem) return { error: problem, vip: problem.includes('VIP') };
  g.entrantIds.push(user.id);
  audit(db, { actorUserId: user.id, action: 'giveaway_entered', targetType: 'giveaway', targetId: g.id });
  return { ok: true };
}

// Fair draw: a cryptographic shuffle of the entrants who are still allowed to win.
function draw(db, g, actor = null) {
  if (g.status !== 'open') return { error: 'This giveaway is already finished.' };
  const users = new Map((db.users || []).map((u) => [u.id, u]));
  const pool = g.entrantIds.filter((uid) => { const u = users.get(uid); return u && !u.bannedAt && !u.isAdmin; });
  for (let i = pool.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [pool[i], pool[j]] = [pool[j], pool[i]]; }
  g.winnerIds = pool.slice(0, g.winnerCount);
  g.status = 'ended'; g.endedAt = now(); g.endedByUserId = actor?.id || null;
  for (const uid of g.winnerIds) {
    appendLedger(db, { userId: uid, amountCents: g.prizeCents, type: 'giveaway_prize', note: 'Giveaway: ' + g.title, giveawayId: g.id, actorUserId: actor?.id || null });
    notify(db, uid, 'tip_received', 'You won a giveaway!', money(g.prizeCents) + ' from "' + g.title + '" was added to your balance.', '/giveaways');
  }
  for (const uid of g.entrantIds.filter((x) => !g.winnerIds.includes(x))) notify(db, uid, 'announcement', 'Giveaway ended', '"' + g.title + '" has ended. Better luck next time!', '/giveaways');
  audit(db, { actorUserId: actor?.id || null, action: 'giveaway_drawn', targetType: 'giveaway', targetId: g.id, after: { winnerIds: g.winnerIds, entrants: g.entrantIds.length, prizeCents: g.prizeCents } });
  return { ok: true, winnerIds: g.winnerIds };
}

function cancel(db, g, actor) {
  if (g.status !== 'open') return { error: 'This giveaway is already finished.' };
  g.status = 'cancelled'; g.endedAt = now(); g.endedByUserId = actor.id;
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

module.exports = { MAX_WINNERS, create, canEnter, enter, draw, cancel, syncGiveaways };
