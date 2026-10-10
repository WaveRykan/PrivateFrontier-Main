// Referrals (owner decisions, October 2026).
// A referred friend counts ("qualified") once they have linked their Roblox account AND finished
// MATCHES_NEEDED matches with an entry (free matches do not count). Each linked Roblox account belongs to one TokenBlox player, so fake
// accounts cannot farm prizes. Prizes come at friend counts, not for every friend:
//   5 friends → the Recruiter title · 10 → the Recruiter border · 20 → the Recruiter avatar ·
//   30 → one month of VIP (given once).
// The prizes are profile items and VIP only (no Tokens, so nothing needs backing). The optional
// Token reward per friend (settings.referralRewardCents, owner only, default 0) still works as
// before: paid from business funds or recorded as unpaid, never as unbacked Tokens.
const { now, money, audit, notify, matchPlayerIds } = require('./store');

const MATCHES_NEEDED = 3;
const TIERS = [
  { friends: 5, type: 'title', item: 'recruiter', name: 'Recruiter title' },
  { friends: 10, type: 'border', item: 'recruiter', name: 'Recruiter border' },
  { friends: 20, type: 'avatar', item: 'recruiter', name: 'Recruiter avatar' },
  { friends: 30, type: 'vip', days: 30, name: '1 month of VIP' }
];
const OWNED = { title: 'ownedTitles', border: 'ownedBorders', avatar: 'ownedAvatars' };

// Only settled matches with an entry count: a free match costs nothing, so it never qualifies a
// referral (kept from the earlier rule, so free matches cannot be farmed for prizes).
function finishedMatches(db, userId) {
  return (db.matches || []).filter((m) => m.status === 'settled' && !m.free && Number(m.entryCents || 0) > 0 && matchPlayerIds(m).includes(userId)).length;
}
function robloxLinked(user) { return Boolean(user?.connections?.roblox?.connected); }
function qualifiedCount(db, referrerId) {
  return (db.referrals || []).filter((r) => r.referrerUserId === referrerId && r.status === 'qualified').length;
}
// Where a referred friend stands, for the referrer's page.
function progressOf(db, referral) {
  const u = (db.users || []).find((x) => x.id === referral.referredUserId);
  return { roblox: robloxLinked(u), matches: Math.min(MATCHES_NEEDED, finishedMatches(db, referral.referredUserId)) };
}

// Gives the referrer every prize their friend count has reached and they have not had yet.
// Each prize is given once (user.referralPrizes records it). Returns the prizes given now.
function grantPrizes(db, referrerId) {
  const user = (db.users || []).find((u) => u.id === referrerId);
  if (!user) return [];
  const count = qualifiedCount(db, referrerId);
  user.referralPrizes = user.referralPrizes && typeof user.referralPrizes === 'object' ? user.referralPrizes : {};
  const given = [];
  for (const tier of TIERS) {
    if (count < tier.friends || user.referralPrizes[tier.friends]) continue;
    if (tier.type === 'vip') require('./shop').extendVip(user, tier.days);
    else {
      const field = OWNED[tier.type];
      user[field] = Array.isArray(user[field]) ? user[field] : [];
      if (!user[field].includes(tier.item)) user[field].push(tier.item);
    }
    user.referralPrizes[tier.friends] = now();
    given.push(tier);
    notify(db, user.id, 'referral', 'Referral prize unlocked', tier.friends + ' friends qualified: you got the ' + tier.name + '.', tier.type === 'vip' ? '/vip' : '/profile?customize=1');
    audit(db, { action: 'referral_prize', targetType: 'user', targetId: user.id, after: { friends: tier.friends, prize: tier.type, item: tier.item || null } });
  }
  return given;
}

// Called after a match settles and after a Roblox account is linked: a pending referral for this
// player qualifies once they have linked Roblox and finished MATCHES_NEEDED matches.
function qualify(db, userId) {
  const referral = (db.referrals || []).find((r) => r.referredUserId === userId && r.status === 'pending');
  if (!referral) return false;
  const user = (db.users || []).find((u) => u.id === userId);
  if (!user?.discordId || !robloxLinked(user) || finishedMatches(db, userId) < MATCHES_NEEDED) return false;
  referral.status = 'qualified'; referral.qualifiedAt = now();
  referral.rewardCents = Math.max(0, Number(db.settings?.referralRewardCents || 0));
  if (referral.rewardCents > 0) {
    // A Token reward is a backed grant from business funds. When TokenBlox cannot back it, it is
    // recorded as not paid (never as unbacked Tokens).
    const economy = require('./economy');
    const held = economy.reserve(db, { key: 'referral:' + referral.id, amountCents: referral.rewardCents, from: 'business', reason: 'Referral reward' });
    if (held.error) { referral.rewardStatus = 'unfunded'; referral.rewardNote = held.error; referral.rewardCents = 0; }
    else {
      const paid = economy.payFromReserve(db, 'referral:' + referral.id, { userId: referral.referrerUserId, amountCents: referral.rewardCents, type: 'referral_reward', fundingRef: 'referral:' + referral.id, idemKey: 'referral:' + referral.id, note: 'Qualified referral reward', ledgerRefs: { referralId: referral.id } });
      referral.rewardStatus = paid.ok ? 'paid' : 'unfunded';
    }
  }
  const count = qualifiedCount(db, referral.referrerUserId);
  const next = TIERS.find((t) => t.friends > count);
  notify(db, referral.referrerUserId, 'referral', 'Friend qualified', (referral.rewardCents > 0 ? 'You earned ' + money(referral.rewardCents) + '. ' : '') + count + ' friend' + (count === 1 ? '' : 's') + ' qualified' + (next ? '; ' + (next.friends - count) + ' more for the ' + next.name + '.' : '.'), '/referrals');
  audit(db, { actorUserId: userId, action: 'referral_qualified', targetType: 'referral', targetId: referral.id, after: { rewardCents: referral.rewardCents } });
  grantPrizes(db, referral.referrerUserId);
  return true;
}

module.exports = { MATCHES_NEEDED, TIERS, finishedMatches, qualifiedCount, progressOf, grantPrizes, qualify };
