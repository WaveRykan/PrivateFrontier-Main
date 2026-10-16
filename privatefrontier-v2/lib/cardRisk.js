'use strict';
// Card-testing protection (owner review, October 2026). People who test stolen cards open many
// card checkouts, from one account or many accounts on one network, and most attempts are
// declined. Each card checkout also costs TokenBlox with the provider. So card payment providers
// have limits that crypto (NOWPayments) does not need. Retrying a crypto purchase stays unlimited.
// No card provider is connected today (Xsolla and PayDo were removed; Card shows as "Soon"), so
// these limits apply to nothing until a card provider is added to CARD_PROVIDERS.
//
// A "card checkout" is a new payment session at a card provider: GET /wallet/orders/:id/pay
// creating a Pay Station token or an invoice. Reopening one that is still valid creates nothing
// and is never limited. The limits are counted from saved orders (checkoutStartedAt plus the
// network and session marks below) and the provider's verified "failed" events, so they survive a
// restart:
//   - per player: CARD.userPerHour / userPerDay new card checkouts;
//   - per sign-in session: CARD.sessionPerHour;
//   - per network (the client's public address, /64 for IPv6): CARD.networkPerHour checkouts and
//     CARD.networkAccountsPerDay different accounts; a network address is stored only as a keyed
//     hash, and private or shared addresses (Railway's proxy, CGNAT) are never counted, so players
//     behind one proxy are never blocked together;
//   - risk signals: an account younger than CARD.newAccountMs gets CARD.newAccountPerDay; after
//     CARD.declinesPerDay declined card payments in a day, card checkouts pause for that player for
//     a day, and after CARD.networkDeclinesPerDay on one network, for that network. Payment holds
//     already stop every purchase (lib/payments.js createOrder).
// A refusal costs nothing and says so, and points to crypto, which these limits do not touch.
const crypto = require('crypto');

const CARD_PROVIDERS = new Set();
const HOUR = 3600000, DAY = 24 * HOUR;
const CARD = {
  userPerHour: 5, userPerDay: 10,
  sessionPerHour: 5,
  networkPerHour: 12, networkAccountsPerDay: 3,
  newAccountMs: DAY, newAccountPerDay: 3,
  declinesPerDay: 3, networkDeclinesPerDay: 6
};

const isCardProvider = (name) => CARD_PROVIDERS.has(String(name || ''));

// The marks saved on an order when a card checkout is opened. Never the raw address.
function hashMark(kind, value) {
  if (!value) return null;
  const key = require('./security').derivedKey('card-risk-v1') || Buffer.from('card-risk-v1-no-ledger-key');
  return crypto.createHmac('sha256', key).update(kind + ':' + value).digest('hex').slice(0, 24);
}
function marksFor(req, auth) {
  const security = require('./security');
  const ip = req ? security.clientIp(req) : null;
  const net = ip && !security.isPrivateAddress(ip) ? hashMark('net', security.networkKey(ip)) : null;
  const sessionKey = auth?.session?.tokenHash || auth?.session?.id || (auth?.token ? crypto.createHash('sha256').update(String(auth.token)).digest('hex') : null);
  return { net, session: sessionKey ? hashMark('session', sessionKey) : null };
}

function cardOrders(db) { return (db.finance?.orders || []).filter((o) => isCardProvider(o.provider) && o.checkoutStartedAt); }
const within = (iso, ms, nowMs) => { const t = Date.parse(iso || ''); return Number.isFinite(t) && nowMs - t < ms && t <= nowMs + 60000; };

// Declined card payments in the last day: verified provider "failed" events on card orders.
function declines(db, test, nowMs) {
  const byId = new Map((db.finance?.orders || []).filter((o) => isCardProvider(o.provider)).map((o) => [o.id, o]));
  // Every recorded event is authentic (signed webhook or the provider's API) and recorded once; a
  // second decline on an already failed order is kept as "refused" but is still a decline.
  return (db.finance?.paymentEvents || []).filter((e) => e.type === 'failed' && within(e.receivedAt, DAY, nowMs) && byId.has(e.orderId) && test(byId.get(e.orderId))).length;
}

// Tests that open many checkouts on purpose switch the limits off with
// PF_TEST_NO_CARD_LIMITS=1, which is ignored in production. A7 in scripts/payment-retry-smoke.js
// tests them with a stand-in card provider (the HTTP test went with PayDo; add one with the next
// card provider).
const switchedOff = () => process.env.PF_TEST_NO_CARD_LIMITS === '1' && process.env.NODE_ENV !== 'production';

// '' when a new card checkout may be opened, otherwise the reason (for the player).
function checkoutProblem(db, user, marks = {}, nowMs = Date.now()) {
  if (switchedOff()) return '';
  const alt = ' Nothing was charged. You can still pay with crypto.';
  const list = cardOrders(db);
  const mine = list.filter((o) => o.userId === user.id);
  if (declines(db, (o) => o.userId === user.id, nowMs) >= CARD.declinesPerDay) return 'Card payments are paused on your account for 24 hours after several declined payments.' + alt + ' Support can help if this is a mistake.';
  if (marks.net && declines(db, (o) => o.checkoutNet === marks.net, nowMs) >= CARD.networkDeclinesPerDay) return 'Card payments from your network are paused for a while after many declined payments.' + alt;
  const ageMs = nowMs - Date.parse(user.createdAt || 0);
  const day = mine.filter((o) => within(o.checkoutStartedAt, DAY, nowMs)).length;
  if (Number.isFinite(ageMs) && ageMs < CARD.newAccountMs && day >= CARD.newAccountPerDay) return 'New accounts can open ' + CARD.newAccountPerDay + ' card payments on their first day.' + alt;
  if (day >= CARD.userPerDay) return 'You opened ' + CARD.userPerDay + ' card payments today. Try again tomorrow.' + alt;
  if (mine.filter((o) => within(o.checkoutStartedAt, HOUR, nowMs)).length >= CARD.userPerHour) return 'You opened several card payments in the last hour. Try again later.' + alt;
  if (marks.session && list.filter((o) => o.checkoutSession === marks.session && within(o.checkoutStartedAt, HOUR, nowMs)).length >= CARD.sessionPerHour) return 'This sign-in opened several card payments in the last hour. Try again later.' + alt;
  if (marks.net) {
    const fromNet = list.filter((o) => o.checkoutNet === marks.net);
    if (fromNet.filter((o) => within(o.checkoutStartedAt, HOUR, nowMs)).length >= CARD.networkPerHour) return 'Many card payments were opened from your network in the last hour. Try again later.' + alt;
    const accounts = new Set(fromNet.filter((o) => within(o.checkoutStartedAt, DAY, nowMs)).map((o) => o.userId));
    if (!accounts.has(user.id) && accounts.size >= CARD.networkAccountsPerDay) return 'Card payments from your network are limited to ' + CARD.networkAccountsPerDay + ' accounts a day.' + alt;
  }
  return '';
}

// A refusal is a risk signal too: one security event per player and day, never one per click.
function noteRefusal(db, user, why, nowMs = Date.now()) {
  const day = new Date(nowMs).toISOString().slice(0, 10);
  const events = db.securityEvents || [];
  if (events.some((e) => e.type === 'card_checkout_limited' && e.userId === user.id && String(e.at || e.createdAt || '').slice(0, 10) === day)) return false;
  require('./security').logEvent(db, { type: 'card_checkout_limited', severity: 'medium', userId: user.id, detail: 'Card checkout refused for @' + user.username + ': ' + String(why).split('.')[0] + '.' });
  return true;
}

module.exports = { CARD, CARD_PROVIDERS, isCardProvider, marksFor, checkoutProblem, noteRefusal, hashMark };
