'use strict';
// Discord giveaways (docs/discord): the four prize types with owner switches, gift card
// reservations, Discord announcements (outbox, lease, debounce, missing/failed) and the
// private button answers. In memory only: no Discord, no network, no real data.
process.env.LEDGER_SECRET = process.env.LEDGER_SECRET || 'discord-giveaways-smoke-ledger-key-0123';
process.env.CF_EDGE_SECRET = 'discord-giveaways-smoke-edge-secret-01234';
process.env.TOKENBLOX_SANDBOX = '1'; // test money only, so Real-Money giveaways can be tried
process.env.TESTPAY_WEBHOOK_SECRET = 'discord-giveaways-smoke-testpay';
delete process.env.NODE_ENV;
delete process.env.DISCORD_GUILD_ID;
const assert = require('node:assert/strict');
const store = require('../lib/store');
const G = require('../lib/giveaways');
const gs = require('../lib/giftshop');
const discord = require('../lib/discord');
const journal = require('../lib/journal');
const economy = require('../lib/economy');
const { fundBusiness, fundStaff } = require('./helpers/fund');

const iso = () => new Date().toISOString();
const from = (cc) => ({ headers: { 'cf-ipcountry': cc, 'x-tokenblox-edge': process.env.CF_EDGE_SECRET } });
const user = (n, extra = {}) => ({ id: 'usr_' + String(n).padStart(4, '0'), username: 'Player' + n, displayName: 'Player' + n, discordId: '93000000000' + String(n).padStart(5, '0'), createdAt: iso(), accountStanding: 'good', notificationPreferences: {}, connections: { roblox: { connected: true, userId: String(7000 + n), username: 'Rbx' + n } }, ...extra });
function world() {
  const db = store.defaultDb();
  db.users = [
    user(1), user(2), user(3, { connections: {} }),
    user(4, { vipUntil: new Date(Date.now() + 86400000).toISOString() }),
    user(9, { username: 'Boss', isAdmin: true, staffRole: 'owner' }),
    user(8, { username: 'Moddy', isAdmin: true, staffRole: 'mod' })
  ];
  store.normalizeDb(db);
  fundBusiness(db, 5000);
  return db;
}
const U = (db, n) => db.users.find((u) => u.id === 'usr_' + String(n).padStart(4, '0'));
const press = (db, n, g, extra = {}) => discord.interact(db, { discordId: typeof n === 'string' ? n : U(db, n).discordId, guildId: '1', customId: 'tbx:gw:enter:' + g.id, ...extra });
const title = (r) => r.body.reply.embeds[0].title;
const live = (db, mode = 'live') => discord.saveSettings(db, U(db, 9), { mode, testChannelId: '111111111111111111' });
let checks = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); checks++; };

// ---- 1. Real Tokens: unchanged behaviour, plus the staff mint limit and new notification type ----
{
  const db = world();
  const owner = U(db, 9), mod = U(db, 8);
  const r = G.create(db, owner, { title: 'Token drop', prizeTokens: 5, winners: 2, vipOnly: false, minutes: 30 });
  ok(r.giveaway && r.giveaway.prizeType === 'tokens', 'real token giveaway created');
  ok(economy.reservedLeft(db, 'giveaway:' + r.giveaway.id) === 1000, 'prize x winners reserved from business funds');
  // Staff need a funded budget and stay inside their personal limit.
  ok(G.create(db, mod, { title: 'Mod drop', prizeTokens: 5, winners: 1, minutes: 30 }).error, 'staff without a budget cannot create one');
  fundStaff(db, mod, 50);
  db.settings.finance = { ...(db.settings.finance || {}), staffBudgets: { [mod.id]: { dailyCents: 300, monthlyCents: 0 } } };
  const over = G.create(db, mod, { title: 'Mod drop', prizeTokens: 5, winners: 1, minutes: 30 });
  ok(over.error && /budget/i.test(over.error), 'staff mint limit is checked when creating a giveaway: ' + over.error);
  ok(G.create(db, mod, { title: 'Mod drop', prizeTokens: 2, winners: 1, minutes: 30 }).giveaway, 'inside the limit works');
  // Other prize types are owner only and off by default.
  ok(/switched off/.test(G.create(db, owner, { title: 'Card', prizeType: 'giftcard', winners: 1, minutes: 30 }).error), 'gift card giveaways are off by default');
  const g = r.giveaway;
  ok(G.enter(db, U(db, 1), g).ok && G.enter(db, U(db, 2), g).ok, 'two players enter on the website');
  ok(G.enter(db, U(db, 1), g).code === 'already', 'no duplicate entries');
  const before = db.ledger.length;
  G.draw(db, g, null);
  ok(g.winnerIds.length === 2 && db.ledger.length === before + 2, 'both winners paid once');
  ok(db.notifications.filter((n) => n.type === 'giveaway_won').length === 2, 'winners get a giveaway_won notice (not a DM type)');
  ok(!db.notifications.some((n) => n.type === 'tip_received' && /giveaway/i.test(n.title)), 'no tip_received (DM) notice for giveaways any more');
  ok(G.draw(db, g, null).error, 'cannot draw twice');
  // An entrant restricted after entering cannot win.
  const g9 = G.create(db, owner, { title: 'Restricted check', prizeTokens: 1, winners: 2, vipOnly: false, minutes: 30 }).giveaway;
  G.enter(db, U(db, 1), g9); G.enter(db, U(db, 2), g9);
  U(db, 2).accountStanding = 'restricted';
  G.draw(db, g9, null);
  ok(g9.winnerIds.length === 1 && g9.winnerIds[0] === U(db, 1).id, 'a player restricted after entering is not drawn');
  U(db, 2).accountStanding = 'good';
  ok(economy.reservedLeft(db, 'giveaway:' + g.id) === 0, 'nothing left reserved');
}

// ---- 2. Gift card giveaways: reservation, no double use, release, delivery, reveal, owner tools ----
{
  const db = world();
  const owner = U(db, 9);
  ok(G.setPrizeTypes(db, U(db, 8), { giftcard: '1' }).error, 'only the owner switches prize types');
  ok(G.setPrizeTypes(db, owner, { tokens: '1', giftcard: '1' }).ok, 'owner switches gift card giveaways on');
  ok(G.setPrizeTypes(db, U(db, 8), { tokens: '1', giftcard: '1', bonus: '1' }).error && G.prizeTypes(db).bonus === false, 'Bonus Token giveaways stay off until the owner switches them on');
  const card = gs.state(db).cards[0];
  gs.confirmRegion(db, owner, card.id, 'global');
  gs.addCodes(db, owner, card.id, ['CODE-AAAA-0001', 'CODE-AAAA-0002', 'CODE-AAAA-0003', 'CODE-AAAA-0004', 'CODE-AAAA-0005'].join('\n'));
  ok(gs.stockOf(card) === 5, 'five codes in stock');
  ok(/owner/.test(G.create(db, U(db, 8), { title: 'Mod card', prizeType: 'giftcard', giftCardId: card.id, winners: 1, minutes: 30 }).error || ''), 'staff cannot create gift card giveaways');
  const tooMany = G.create(db, owner, { title: 'Big card drop', prizeType: 'giftcard', giftCardId: card.id, cardsPerWinner: 3, winners: 2, minutes: 30 });
  ok(/Only 5/.test(tooMany.error || ''), 'refused when stock is too small: ' + tooMany.error);
  ok(gs.stockOf(card) === 5, 'a refused giveaway reserves nothing');
  const a = G.create(db, owner, { title: 'Card drop A', prizeType: 'giftcard', giftCardId: card.id, cardsPerWinner: 1, winners: 3, minutes: 30, vipOnly: false }).giveaway;
  ok(a && gs.stockOf(card) === 2, 'three codes reserved, two left in stock');
  ok(G.create(db, owner, { title: 'Card drop B', prizeType: 'giftcard', giftCardId: card.id, winners: 3, minutes: 30 }).error, 'a second giveaway cannot take reserved codes');
  const b = G.create(db, owner, { title: 'Card drop B', prizeType: 'giftcard', giftCardId: card.id, winners: 1, minutes: 30, vipOnly: false }).giveaway;
  ok(b && gs.stockOf(card) === 1, 'second giveaway takes a different code');
  const keysA = new Set(gs.reservedCodes(db, 'giveaway:' + a.id).map((x) => x.code.id)), keysB = gs.reservedCodes(db, 'giveaway:' + b.id).map((x) => x.code.id);
  ok(keysB.every((k) => !keysA.has(k)), 'no code is reserved twice');
  // A purchase can only take the free code.
  const free = card.codes.filter(gs.isFree);
  ok(free.length === 1 && !free[0].reservedFor, 'buy() only sees the unreserved code');
  ok(gs.removeCode(db, owner, card.id, [...keysA][0]).error, 'a reserved code cannot be removed');
  ok(gs.deleteCard(db, owner, card.id).error, 'a card with reserved codes cannot be deleted');
  // A card that works everywhere needs no location: Discord enters directly, once, into the same
  // list the website uses (owner decision 3, final).
  ok(title(press(db, 1, a)) === '🎉 You\'re entered!' && a.entrantIds.filter((x) => x === U(db, 1).id).length === 1, 'Discord enters a global gift card giveaway directly');
  ok(G.enter(db, U(db, 1), a, { via: 'website', req: from('US') }).code === 'already', 'the website sees the same entry (no duplicate)');
  // Only one entrant for 3 winners: two codes go back to stock.
  G.draw(db, a, null);
  ok(a.winnerIds.length === 1 && gs.stockOf(card) === 3, 'unused codes released after the draw');
  const mine = gs.deliveriesFor(db, U(db, 1).id);
  ok(mine.length === 1 && mine[0].source === 'giveaway' && mine[0].code === null, 'winner has an unrevealed giveaway delivery');
  ok(G.draw(db, a, null).error && gs.deliveriesFor(db, U(db, 1).id).length === 1, 'no second delivery');
  ok(gs.giveReservedCode(db, 'giveaway:' + a.id, U(db, 1).id, { giveawayId: a.id, slot: 0 }).duplicate, 'delivery is idempotent per winner and slot');
  // Owner swaps the unrevealed code; the old one goes back to stock.
  const oldCode = mine[0].codeId;
  ok(gs.swapGiveawayCode(db, U(db, 8), mine[0].id).error, 'only the owner swaps');
  ok(gs.swapGiveawayCode(db, owner, mine[0].id).ok, 'owner swaps the code');
  ok(gs.state(db).deliveries.find((d) => d.id === mine[0].id).codeId !== oldCode && card.codes.find((c) => c.id === oldCode).soldAt === null, 'old code back in stock');
  ok(gs.reveal(db, U(db, 1), mine[0].id, { req: from('US') }).ok, 'winner reveals through the normal flow');
  ok(/CODE-AAAA-000\d/.test(gs.deliveriesFor(db, U(db, 1).id)[0].code), 'revealed code is readable by the winner only');
  ok(gs.swapGiveawayCode(db, owner, mine[0].id).error, 'a revealed code cannot be swapped');
  // Cancelling releases every reserved code.
  G.cancel(db, b, owner);
  ok(gs.reservedCodes(db, 'giveaway:' + b.id).length === 0, 'cancel releases the reservation');
  // Manual fulfilment.
  const c = G.create(db, owner, { title: 'Card drop C', prizeType: 'giftcard', giftCardId: card.id, winners: 1, minutes: 30, vipOnly: false }).giveaway;
  G.enter(db, U(db, 2), c, { via: 'website', req: from('US') }); G.draw(db, c, null);
  const dC = gs.deliveriesFor(db, U(db, 2).id)[0];
  ok(gs.fulfilGiveawayByHand(db, owner, dC.id, 'x').error, 'a reason is required');
  ok(gs.fulfilGiveawayByHand(db, owner, dC.id, 'Sent a PSN card by email').ok, 'owner fulfils by hand');
  ok(gs.reveal(db, U(db, 2), dC.id, { req: from('US') }).error, 'a hand-fulfilled prize cannot also be revealed');
  ok(db.auditLog.some((x) => x.action === 'giveaway_giftcard_manual') && db.auditLog.some((x) => x.action === 'gift_store_codes_reserved'), 'audited');
}

// ---- 3. Real-Money giveaways: funded first, website entry with country rule, winner hold ----
{
  const db = world();
  const owner = U(db, 9);
  ok(G.setPrizeTypes(db, owner, { tokens: '1', cash: '1' }).ok, 'cash switch can be on while (sandbox) real money is on');
  const r = G.create(db, owner, { title: 'Cash drop', prizeType: 'cash', prizeUsd: 10, winners: 1, minutes: 30, vipOnly: false });
  ok(r.giveaway && r.giveaway.prizeCurrency === 'USD' && economy.reservedLeft(db, 'giveaway:' + r.giveaway.id) === 1000, '$10 reserved before opening');
  ok(title(press(db, 1, r.giveaway)) === '🎉 You\'re entered!', 'sandbox (country rules off, as on the website): Discord enters directly');
  ok(G.enter(db, U(db, 1), r.giveaway, { via: 'website', req: from('US') }).code === 'already', 'no second entry from the website');
  G.draw(db, r.giveaway, null);
  const hold = journal.balance(db, 'player:' + U(db, 1).id + ':cash:hold');
  ok(hold === -1000, 'winner gets $10 on hold (journal)');
  ok((db.finance.cashHolds || []).some((h) => h.giveawayId === r.giveaway.id && h.userId === U(db, 1).id), 'a winner hold record exists');
  ok(economy.reservedLeft(db, 'giveaway:' + r.giveaway.id) === 0, 'reservation used up');
  ok(/funded/.test(G.create(db, owner, { title: 'Huge', prizeType: 'cash', prizeUsd: 10000, winners: 10, minutes: 30 }).error || ''), 'never unfunded: refused without enough business funds');
}

// ---- 3b. Direct Discord entry with real country rules (owner decision 3, final) ----
// Real money stays switched off in production; here the switch is forced on in memory only, to
// prove every check that would apply. Country comes only from what the player's own website
// visits verified (user.location) or a staff override; never the bot.
{
  const fa = require('../lib/financeAdmin'), location = require('../lib/location'), countries = require('../lib/countries');
  const realActive = fa.realMoneyActive, sandboxEnv = process.env.TOKENBLOX_SANDBOX;
  const db = world();
  const owner = U(db, 9);
  G.setPrizeTypes(db, owner, { tokens: '1', cash: '1', giftcard: '1' });
  const cashG = G.create(db, owner, { title: 'Cash drop 2', prizeType: 'cash', prizeUsd: 5, winners: 1, minutes: 30, vipOnly: false }).giveaway;
  const card = gs.state(db).cards[0];
  gs.confirmRegion(db, owner, card.id, 'US');
  gs.addCodes(db, owner, card.id, 'CODE-BBBB-0001\nCODE-BBBB-0002');
  const cardG = G.create(db, owner, { title: 'US card drop', prizeType: 'giftcard', giftCardId: card.id, winners: 1, minutes: 30, vipOnly: false }).giveaway;
  ok(cashG && cardG && gs.restricted(db, card), 'cash and US-only gift card giveaways open');
  delete process.env.TOKENBLOX_SANDBOX;
  try {
    const seen = (u, cc, ago = 3600000, extra = {}) => { u.location = { country: cc, firstSeenAt: new Date(Date.now() - 30 * 86400000).toISOString(), lastSeenAt: new Date(Date.now() - ago).toISOString(), robloxUserId: String(u.connections.roblox.userId), changes: [], ...extra }; };
    const p1 = U(db, 1), p2 = U(db, 2), p4 = U(db, 4);
    // Real money switched off: closed, from Discord and website alike.
    fa.realMoneyActive = () => false;
    ok(title(press(db, 1, cashG)) === 'Not available' && !cashG.entrantIds.length, 'real money off: Real-Money giveaways closed');
    fa.realMoneyActive = () => true;
    // No verified location yet → private answer with Complete Entry on TokenBlox, not entered.
    let r = press(db, 1, cashG);
    ok(title(r) === '📍 Complete your entry on TokenBlox' && /not\*\* entered yet/.test(r.body.reply.embeds[0].description) && r.body.reply.components[0].components[0].label === 'Complete Entry on TokenBlox' && r.body.reply.components[0].components[0].url.endsWith('/giveaways#' + cashG.id), 'unavailable location → Complete Entry on TokenBlox');
    ok(!cashG.entrantIds.length && !r.changed, 'nothing saved');
    // Verified recent visit but no declared residence → the money rule asks for it.
    seen(p1, 'US');
    ok(/country of residence/.test(G.enter(db, p1, cashG, { via: 'discord' }).error), 'Real Money needs a country of residence');
    p1.residency = { code: 'US', setAt: new Date().toISOString() };
    ok(/not available in United States/.test(G.enter(db, p1, cashG, { via: 'discord' }).error), 'Real-Money giveaways blocked by default in every country');
    countries.setRules(db, owner, ['US'], 'giveaway_cash', true);
    r = press(db, 1, cashG);
    ok(title(r) === '🎉 You\'re entered!' && cashG.entrantIds.length === 1, 'every check passed → entered directly from Discord');
    ok(title(press(db, 1, cashG)) === '✅ Already participating' && G.enter(db, p1, cashG, { via: 'website', req: from('US') }).code === 'already', 'no duplicate from Discord or the website');
    // Stale, changed, mismatched or other-Roblox locations are not trusted.
    p2.residency = { code: 'US', setAt: new Date().toISOString() };
    seen(p2, 'US', 2 * 86400000);
    ok(G.enter(db, p2, cashG, { via: 'discord' }).reason === 'stale', 'a location older than a day → website');
    seen(p2, 'US', 3600000, { changes: [{ from: 'GB', to: 'US', at: new Date(Date.now() - 86400000).toISOString() }] });
    ok(G.enter(db, p2, cashG, { via: 'discord' }).reason === 'changed', 'a recent country change → website');
    seen(p2, 'GB');
    ok(G.enter(db, p2, cashG, { via: 'discord' }).reason === 'mismatch', 'detected country differs from residence → website');
    seen(p2, 'US', 3600000, { robloxUserId: '1' });
    ok(G.enter(db, p2, cashG, { via: 'discord' }).code === 'website', 'a location recorded for another Roblox account → website');
    p2.location = null; p2.locationOverride = { country: 'US', reason: 'Checked documents', byUserId: owner.id, at: new Date().toISOString(), robloxUserId: String(p2.connections.roblox.userId) };
    ok(G.enter(db, p2, cashG, { via: 'discord' }).ok, 'a staff location override counts as verified');
    // Restricted gift card: US only.
    seen(p4, 'GB'); p4.residency = { code: 'GB', setAt: new Date().toISOString() };
    r = press(db, 4, cardG);
    ok(title(r) === '🌍 Not available in your country' && !cardG.entrantIds.length, 'gift card region check from the stored location (GB refused)');
    ok(title(press(db, 3, cardG)) === '🔗 Roblox Verification Required', 'Roblox still required');
    seen(p1, 'US');
    ok(title(press(db, 1, cardG)) === '🎉 You\'re entered!', 'US player enters the US-only card directly');
    const vipCard = G.create(db, owner, { title: 'US VIP card', prizeType: 'giftcard', giftCardId: card.id, winners: 1, minutes: 30, vipOnly: true }).giveaway;
    ok(title(press(db, 1, vipCard)) === '👑 VIP only', 'VIP requirement checked before the location');
    // Discord announcement explains how entry works.
    const msg = discord.giveawayMessage(db, cardG);
    ok(msg.embeds[0].fields.some((f) => f.name === 'How to enter' && /verified on your recent TokenBlox visits/.test(f.value)), 'announcement explains the location rule');
    ok(location.STORED_MAX_AGE_MS === 86400000, 'stored location is trusted for one day');
  } finally {
    fa.realMoneyActive = realActive;
    if (sandboxEnv !== undefined) process.env.TOKENBLOX_SANDBOX = sandboxEnv;
  }
}

// ---- 4. Discord buttons: account states and every private answer ----
{
  const db = world();
  const owner = U(db, 9);
  const g = G.create(db, owner, { title: 'Open drop', prizeTokens: 1, winners: 1, vipOnly: false, minutes: 30 }).giveaway;
  const vipG = G.create(db, owner, { title: 'VIP drop', prizeTokens: 1, winners: 1, vipOnly: true, minutes: 30 }).giveaway;
  ok(title(press(db, '99999999999999999', g)) === 'TokenBlox Account Required', 'unknown Discord id → account required');
  ok(title(press(db, 3, g)) === '🔗 Roblox Verification Required', 'no Roblox → verification required');
  ok(press(db, 3, g).body.reply.components[0].components[0].url.endsWith('/connections/roblox'), 'Link Roblox button');
  const entered = press(db, 1, g);
  ok(title(entered) === '🎉 You\'re entered!' && entered.changed && g.entrantIds.includes(U(db, 1).id), 'verified player is entered and it is saved');
  ok(title(press(db, 1, g)) === '✅ Already participating', 'already participating');
  ok(title(press(db, 1, vipG)) === '👑 VIP only', 'VIP restriction');
  ok(title(press(db, 4, vipG)) === '🎉 You\'re entered!', 'VIP enters a VIP giveaway');
  U(db, 2).accountStanding = 'suspended';
  ok(title(press(db, 2, g)) === 'Account restricted', 'restricted account');
  ok(title(press(db, 9, g)) === 'Staff can\'t enter', 'staff');
  G.cancel(db, vipG, owner);
  ok(title(press(db, 1, vipG)) === '⛔ Giveaway cancelled', 'cancelled');
  g.endsAt = new Date(Date.now() - 1000).toISOString();
  ok(title(press(db, 4, g)) === '⌛ Giveaway ended', 'expired');
  ok(press(db, 1, g, { customId: 'tbx:gw:enter:gvw_nothere' }).status === 400 && title(press(db, 1, g, { customId: 'tbx:gw:enter:gvw_00ff' })) === 'Giveaway not found', 'unknown giveaway');
  ok(press(db, 1, g, { customId: 'ticketq:claim:x' }).status === 400, 'foreign custom ids are refused');
  ok(discord.interact(db, { discordId: 'abc', customId: 'tbx:gw:enter:' + g.id }).status === 400, 'bad Discord id refused');
  process.env.DISCORD_GUILD_ID = '424242424242424242';
  ok(press(db, 1, g).status === 403, 'presses from another server are refused');
  delete process.env.DISCORD_GUILD_ID;
  // Every reply is plain Discord JSON with no private data beyond the presser's own.
  ok(JSON.stringify(press(db, 1, g).body).length < 4000, 'small replies');
}

// ---- 5. Announcements: off by default, lease, duplicates, debounce, final edit, missing, failure ----
{
  const db = world();
  const owner = U(db, 9);
  const g = G.create(db, owner, { title: 'Announce me', description: 'Weekend drop', prizeTokens: 3, winners: 1, vipOnly: false, minutes: 30 }).giveaway;
  ok(discord.outbox(db).posts.length === 0, 'Discord is off by default: nothing is posted');
  ok(discord.saveSettings(db, U(db, 8), { mode: 'live' }).error, 'only the owner turns Discord on');
  ok(discord.saveSettings(db, owner, { mode: 'test' }).error, 'test mode needs a test channel');
  live(db, 'test');
  let box = discord.outbox(db);
  ok(box.posts.length === 1 && box.posts[0].channelId === '111111111111111111', 'test mode posts to the private test channel only');
  ok(discord.outbox(db).posts.length === 0, 'the lease stops a second copy while the first is being posted');
  const p = box.posts[0];
  const emb = p.message.embeds[0];
  ok(/Announce me/.test(emb.title) && emb.fields.some((f) => f.name === 'Participants' && f.value === '0') && emb.fields.some((f) => /<t:\d+:R>/.test(f.value)), 'embed: title, participants, Discord timestamps');
  ok(p.message.components[0].components[0].custom_id === 'tbx:gw:enter:' + g.id && p.message.components[0].components[1].url.includes('/giveaways#' + g.id), 'Participate + View on TokenBlox buttons');
  ok(discord.linked(db, 'giveaway', g.id, { token: 'wrong', channelId: p.channelId, messageId: '222222222222222222', hash: p.hash }).duplicate, 'a copy without the lease is a duplicate');
  ok(discord.linked(db, 'giveaway', g.id, { token: p.token, channelId: p.channelId, messageId: '222222222222222222', hash: p.hash }).ok, 'linked');
  ok(discord.outbox(db).posts.length === 0 && discord.outbox(db).edits.length === 0, 'exactly one announcement, nothing to edit');
  // Entries change the count: the edit waits for the 10 s gap, then one edit carries all of them.
  for (const n of [1, 2]) press(db, n, g);
  ok(discord.outbox(db).edits.length === 0, 'participant edits are debounced');
  g.discord.editedAt = new Date(Date.now() - 11000).toISOString();
  box = discord.outbox(db);
  ok(box.edits.length === 1 && box.edits[0].message.embeds[0].fields.find((f) => f.name === 'Participants').value === '2', 'one edit with the new count');
  discord.edited(db, 'giveaway', g.id, box.edits[0]);
  // The draw is a status change: edited at once, button disabled, winner shown.
  G.draw(db, g, null);
  box = discord.outbox(db);
  const fin = box.edits[0];
  ok(fin && fin.final && fin.message.components[0].components[0].disabled === true, 'final edit disables Participate');
  ok(fin.message.embeds[0].fields.some((f) => /Winner/.test(f.name) && /@Rbx[12]/.test(f.value)), 'winners shown (Roblox names)');
  ok(fin.message.embeds[0].fields.some((f) => f.name === 'Prize status' && /Paid/.test(f.value)), 'prize status shown');
  discord.edited(db, 'giveaway', g.id, fin);
  ok(discord.outbox(db).edits.length === 0, 'no repeated edits');
  // Switching to Live moves the open announcements to the real channel, replacing the test copy.
  const g2 = G.create(db, owner, { title: 'Second', prizeTokens: 1, winners: 1, vipOnly: false, minutes: 30 }).giveaway;
  const t = discord.outbox(db).posts[0];
  discord.linked(db, 'giveaway', g2.id, { token: t.token, channelId: t.channelId, messageId: '333333333333333333', hash: t.hash });
  live(db, 'live');
  const moved = discord.outbox(db).posts;
  ok(moved.length === 1 && moved[0].id === g2.id && moved[0].channelId === discord.DEFAULT_CHANNELS.giveaways && moved[0].replace && moved[0].replace.messageId === '333333333333333333', 'live mode reposts open ones in the giveaway channel and removes the test copy');
  ok(!moved.some((x) => x.id === g.id), 'finished giveaways are not posted when going live');
  // Lease expiry: the next attempt is a recovery (find own message instead of reposting).
  g2.discord.lease.until = new Date(Date.now() - 1).toISOString();
  const again = discord.outbox(db).posts[0];
  ok(again.recover === true, 'an expired lease is retried as a recovery');
  discord.linked(db, 'giveaway', g2.id, { token: again.token, channelId: again.channelId, messageId: '444444444444444444', hash: again.hash });
  // Deleted by hand: forgotten, and posted again while open.
  ok(discord.missing(db, 'giveaway', g2.id, { messageId: '444444444444444444' }).ok, 'missing message is forgotten');
  ok(discord.outbox(db).posts.some((x) => x.id === g2.id), 'an open giveaway is posted again');
  // Failures back off.
  g2.discord.lease.until = new Date(Date.now() - 1).toISOString();
  const f = discord.failed(db, 'giveaway', g2.id, { stage: 'post', code: '50013', message: 'Missing Permissions' });
  ok(f.ok && discord.outbox(db).posts.length === 0, 'after a failure the item waits (backoff)');
  ok(discord.status(db).some((x) => x.id === g2.id && x.lastError && x.lastError.code === '50013'), 'owner sees the last error');
  ok(db.auditLog.some((x) => x.action === 'discord_settings_updated'), 'Discord settings changes are audited');
  ok(discord.saveSettings(db, owner, { mode: 'live', giveawayChannelId: 'abc' }).error, 'bad channel ids refused');
}

// ---- 5b. Draw-time eligibility (owner answer 4): VIP and Roblox are checked again at the draw,
// the rule is shown before entering, and ineligible entrants are left out before the shuffle. ----
{
  const db = world();
  const owner = U(db, 9);
  const vipSoon = new Date(Date.now() + 86400000).toISOString();
  for (const n of [1, 2]) U(db, n).vipUntil = vipSoon;
  const g = G.create(db, owner, { title: 'VIP drop', prizeTokens: 1, winners: 3, vipOnly: true, minutes: 30 }).giveaway;
  // Disclosure before entry: website card, Discord announcement and the Discord "entered" answer.
  ok(/Checked again when the giveaway ends: an active VIP membership/.test(G.drawRuleText(g)) && /left out before the random draw/.test(G.drawRuleText(g)), 'the draw rule names VIP and says ineligible entrants are left out');
  live(db);
  const msg = discord.giveawayMessage(db, g);
  ok(msg.embeds[0].fields.some((f) => f.name === 'Checked at the draw' && f.value === G.drawRuleText(g)), 'the Discord announcement shows the draw rule');
  const r1 = press(db, 1, g);
  ok(title(r1) === '🎉 You\'re entered!' && r1.body.reply.embeds[0].description.includes(G.drawRuleText(g)), 'the Discord entry answer repeats the draw rule');
  ok(G.enter(db, U(db, 2), g).ok && G.enter(db, U(db, 4), g).ok, 'two more VIP entrants on the website');
  // Roblox is required at the draw whenever Roblox linking is switched on.
  process.env.BLOXLINK_API_KEY = 'test-only-key'; process.env.DISCORD_GUILD_ID = '600000000000000001';
  ok(/a linked Roblox account/.test(G.drawRuleText(g)), 'with Roblox linking on, the rule names the Roblox account');
  U(db, 1).vipUntil = new Date(Date.now() - 1000).toISOString(); // VIP lapsed after entering
  U(db, 2).connections = { roblox: { connected: false } };        // Roblox unlinked after entering
  const notesBefore = db.notifications.length;
  // The shuffle never sees the two ineligible entrants: with 3 winners, only player 4 can win.
  G.draw(db, g, owner);
  ok(g.winnerIds.length === 1 && g.winnerIds[0] === U(db, 4).id, 'only the still-eligible entrant can win (3 places, 1 eligible)');
  ok(g.drawExcluded.length === 2 && g.drawExcluded.find((x) => x.userId === U(db, 1).id).reason === 'vip' && g.drawExcluded.find((x) => x.userId === U(db, 2).id).reason === 'roblox', 'the excluded entrants and reasons are recorded');
  const told = db.notifications.slice(notesBefore);
  ok(told.some((n) => n.userId === U(db, 1).id && /VIP membership had ended/.test(n.message)) && told.some((n) => n.userId === U(db, 2).id && /Roblox account was no longer linked/.test(n.message)), 'left-out entrants are told why');
  ok(db.ledger.filter((e) => e.type === 'giveaway_prize' && JSON.stringify(e).includes(g.id)).length === 1 && economy.reservedLeft(db, 'giveaway:' + g.id) === 0, 'one prize paid, the two unused places released');
  // With Roblox linking off, nobody can link, so it is not required (the same rule as the website).
  delete process.env.BLOXLINK_API_KEY; delete process.env.DISCORD_GUILD_ID;
  const g2 = G.create(db, owner, { title: 'Open drop', prizeTokens: 1, winners: 1, vipOnly: false, minutes: 30 }).giveaway;
  G.enter(db, U(db, 2), g2);
  G.draw(db, g2, owner);
  ok(g2.winnerIds[0] === U(db, 2).id && !/Roblox/.test(G.drawRuleText(g2)), 'Roblox linking off: not required and not mentioned');
  ok(G.drawProblem(U(db, 9), g2) === 'staff' && G.drawProblem(null, g2) === 'restricted', 'staff and missing accounts are never drawn');
}

// ---- 6. Concurrency: many presses at once never double-enter ----
{
  const db = world();
  const g = G.create(db, U(db, 9), { title: 'Rush', prizeTokens: 1, winners: 1, vipOnly: false, minutes: 30 }).giveaway;
  const results = [];
  for (let i = 0; i < 25; i++) results.push(press(db, 1, g), press(db, 2, g));
  ok(g.entrantIds.length === 2 && results.filter((r) => title(r) === '🎉 You\'re entered!').length === 2, 'each player entered exactly once');
}

console.log('discord giveaways smoke passed (' + checks + ' checks)');
