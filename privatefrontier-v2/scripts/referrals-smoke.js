'use strict';
// Referral prizes (lib/referrals.js, owner decisions October 2026): a friend counts once they have
// linked Roblox and finished 3 matches; 5 friends → Recruiter title, 10 → border, 20 → avatar,
// 30 → one month of VIP, each given once. No Tokens are created.
process.env.LEDGER_SECRET = process.env.LEDGER_SECRET || 'referrals-smoke-ledger-secret';
const assert = require('node:assert/strict');
const store = require('../lib/store');
const referrals = require('../lib/referrals');
const shop = require('../lib/shop');

const db = store.defaultDb();
const iso = () => new Date().toISOString();
const user = (n, extra = {}) => ({ id: 'usr_' + String(n).padStart(4, '0'), username: 'Friend' + n, discordId: '9300000000000' + String(n).padStart(4, '0'), createdAt: iso(), connections: {}, ...extra });
const referrer = user(1, { username: 'Recruiter1' });
db.users.push(referrer);
store.normalizeDb(db);
const ledgerBefore = db.ledger.length;
let mid = 0;
const addFriend = (n, { roblox = true, matches = 3 } = {}) => {
  const f = user(100 + n, roblox ? { connections: { roblox: { connected: true, userId: String(5000 + n), username: 'Rbx' + n } } } : {});
  db.users.push(f);
  db.referrals.push({ id: 'ref_' + n, referrerUserId: referrer.id, referredUserId: f.id, status: 'pending', createdAt: iso() });
  for (let i = 0; i < matches; i++) db.matches.push({ id: 'mat_r' + (++mid).toString(16).padStart(6, '0'), status: 'settled', mode: '1v1', creatorId: f.id, joinerId: referrer.id, creatorPlayerIds: [f.id], joinerPlayerIds: [referrer.id], free: false, entryCents: 100 });
  return f;
};

// Not counted: no Roblox, or fewer than 3 finished matches.
const noRoblox = addFriend(0, { roblox: false });
assert.equal(referrals.qualify(db, noRoblox.id), false, 'no Roblox linked: not counted');
const twoMatches = addFriend(900, { matches: 2 });
assert.equal(referrals.qualify(db, twoMatches.id), false, 'two matches: not counted yet');
// Linking Roblox later qualifies the friend (lib/connections.js applyLink calls qualify).
require('../lib/connections').applyLink(db, noRoblox, 'roblox', { userId: '7777', username: 'LateLinker' });
assert.equal(db.referrals.find((r) => r.id === 'ref_0').status, 'qualified', 'qualifies as soon as Roblox is linked');

for (let n = 1; n <= 3; n++) assert.equal(referrals.qualify(db, addFriend(n).id), true);
assert.equal(referrals.qualifiedCount(db, referrer.id), 4);
assert.ok(!referrer.ownedTitles.includes('recruiter'), 'nothing before 5 friends');
referrals.qualify(db, addFriend(4).id);
assert.ok(referrer.ownedTitles.includes('recruiter'), '5 friends: Recruiter title');
assert.ok(!referrer.ownedBorders.includes('recruiter'));
for (let n = 5; n <= 9; n++) referrals.qualify(db, addFriend(n).id);
assert.ok(referrer.ownedBorders.includes('recruiter'), '10 friends: Recruiter border');
for (let n = 10; n <= 19; n++) referrals.qualify(db, addFriend(n).id);
assert.ok(referrer.ownedAvatars.includes('recruiter'), '20 friends: Recruiter avatar');
assert.ok(!referrer.vipUntil || Date.parse(referrer.vipUntil) < Date.now(), 'no VIP before 30');
for (let n = 20; n <= 29; n++) referrals.qualify(db, addFriend(n).id);
const vip = Date.parse(referrer.vipUntil);
assert.ok(vip > Date.now() + 29 * 86400000 && vip < Date.now() + 31 * 86400000, '30 friends: one month of VIP');
// Given once: more friends never repeat a prize.
for (let n = 30; n <= 65; n++) referrals.qualify(db, addFriend(n).id);
assert.equal(Date.parse(referrer.vipUntil), vip, 'VIP is given once');
assert.equal(referrer.ownedTitles.filter((x) => x === 'recruiter').length, 1);
assert.equal(referrals.grantPrizes(db, referrer.id).length, 0, 'calling again gives nothing');
assert.deepEqual(Object.keys(referrer.referralPrizes).sort(), ['10', '20', '30', '5']);
// No Tokens are created (the per-friend Token reward is 0 by default).
assert.equal(db.ledger.length, ledgerBefore, 'no ledger entries');
// The prizes are real locker items, listed with Referral as their kind and sorted last.
assert.deepEqual(shop.rarityLabel('avatar', 'recruiter'), { key: 'achievement', name: 'Referral' });
assert.ok(shop.avatarArt('recruiter').includes('<svg'));
assert.equal(shop.sortLocker('title', ['recruiter', 'newbie']).join(), 'newbie,recruiter');
// One Roblox account qualifies one referral: unlinking it and linking it to the next referred
// account does not count again (also for a referral qualified before the Roblox ID was stored).
{
  const connections = require('../lib/connections');
  const count = referrals.qualifiedCount(db, referrer.id);
  const altOne = addFriend(800, { roblox: false }), altTwo = addFriend(801, { roblox: false });
  const farm = { userId: '424242', username: 'FarmBlox', verifiedVia: 'bloxlink' };
  assert.ok(connections.applyLink(db, altOne, 'roblox', { ...farm }).connection);
  const first = db.referrals.find((r) => r.referredUserId === altOne.id);
  assert.equal(first.status, 'qualified');
  assert.equal(first.robloxUserId, '424242', 'the Roblox account is stored on the referral');
  altOne.connections.roblox = { connected: false, username: null, userId: null, connectedAt: null, previousUserId: '424242', relinkAvailableAt: iso() };
  assert.ok(connections.applyLink(db, altTwo, 'roblox', { ...farm }).connection, 'the account itself can be linked again');
  assert.equal(db.referrals.find((r) => r.referredUserId === altTwo.id).status, 'pending', 'but it does not qualify a second referral');
  delete first.robloxUserId;
  assert.equal(referrals.qualify(db, altTwo.id), false, 'an older record is matched through the friend\'s last Roblox account');
  assert.equal(referrals.qualifiedCount(db, referrer.id), count + 1);
}
console.log('TokenBlox referral prize tests passed');
