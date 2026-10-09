// Read-only review of legacy (unbacked) Tokens: where every existing balance came from
// (owner decisions 2 and 18). Usage:
//   node scripts/finance-legacy-review.js <db.json or uncompressed backup> [--csv out.csv]
// It never writes to the database file. It lists, per player, how their legacy Tokens arrived
// (starting credits, staff credits, Token requests, prizes, gift cards, match results, tips ...)
// and every credit that could have been sold for real money outside the website, so the owner
// can check them against PayPal, bank or Discord records. Until a reviewed migration says
// otherwise, all of these Tokens stay legacy: they never become backed and never cash.
const fs = require('fs');
const file = process.argv[2];
if (!file) { console.error('Usage: node scripts/finance-legacy-review.js <db.json> [--csv out.csv]'); process.exit(1); }
const csvAt = process.argv.indexOf('--csv');
const db = JSON.parse(fs.readFileSync(file, 'utf8'));
const name = (id) => (db.users || []).find((u) => u.id === id)?.username || id || 'system';
const tokens = (c) => (Number(c || 0) / 100).toFixed(2);
const MONEY_WORDS = /\b(paypal|paid|pay|payment|bought|buy|purchase|usd|dollar|\$|venmo|cash ?app|crypto|btc|eth|usdt|bank|transfer|robux|invoice)\b/i;
const legacy = (e) => !e.pool || e.pool === 'promo';
const SOURCE = { test_credit: 'starting or test credit', admin_credit: 'staff credit', admin_adjustment: 'staff adjustment', test_purchase_credit: 'Token request (approved)', promo_grant: 'owner promo grant', giveaway_prize: 'giveaway', tournament_prize: 'tournament prize', referral_reward: 'referral', gift_card_redeem: 'staff gift card', match_prize: 'match winnings', match_refund: 'match refund', tip_received: 'tip received' };

const per = new Map();
for (const e of db.ledger || []) {
  if (!e.userId || !legacy(e)) continue;
  const p = per.get(e.userId) || { balance: 0, in: {} };
  p.balance += Number(e.amountCents || 0);
  if (Number(e.amountCents) > 0) { const k = SOURCE[e.type] || e.type; p.in[k] = (p.in[k] || 0) + Number(e.amountCents); }
  per.set(e.userId, p);
}
const total = [...per.values()].reduce((s, p) => s + p.balance, 0);
const requests = (db.tokenPurchaseRequests || []).filter((r) => r.status === 'approved');
const staff = (db.ledger || []).filter((e) => ['admin_adjustment', 'admin_credit', 'promo_grant'].includes(e.type) && Number(e.amountCents) > 0);
const suspicious = staff.filter((e) => MONEY_WORDS.test(String(e.note || '')));
const giftCards = (db.giftCards || []).filter((c) => !c.paid && (c.redemptions || []).length && MONEY_WORDS.test(String(c.label || '')));

console.log('TokenBlox legacy Token review (read-only) — ' + file);
console.log('Users: ' + (db.users || []).length + ' · ledger entries: ' + (db.ledger || []).length + ' · legacy Tokens held now: ' + tokens(total));
console.log('\n1. Where each player\'s legacy Tokens came from (largest balances first):');
for (const [uid, p] of [...per.entries()].sort((a, b) => b[1].balance - a[1].balance).slice(0, 200)) {
  console.log('  @' + name(uid) + '  holds ' + tokens(p.balance) + '  ← ' + Object.entries(p.in).sort((a, b) => b[1] - a[1]).map(([k, v]) => k + ' ' + tokens(v)).join(', '));
}
console.log('\n2. Approved Token requests (' + requests.length + ', ' + tokens(requests.reduce((s, r) => s + Number(r.amountCents || 0), 0)) + ' Tokens) — check each against a real payment:');
for (const r of requests) console.log('  ' + (r.handledAt || r.createdAt) + '  @' + name(r.userId) + '  ' + tokens(r.amountCents) + ' Tokens  approved by @' + name(r.handledByUserId) + (r.referralCode ? '  ref ' + r.referralCode : '') + (r.decisionReason ? '  "' + r.decisionReason + '"' : ''));
console.log('\n3. Staff credits whose note mentions money or payment (' + suspicious.length + ' of ' + staff.length + '):');
for (const e of suspicious) console.log('  ' + e.createdAt + '  @' + name(e.userId) + '  ' + tokens(e.amountCents) + ' Tokens  by @' + name(e.actorUserId) + '  "' + e.note + '"  ' + e.id);
console.log('\n4. Redeemed staff gift cards whose label mentions money (' + giftCards.length + '):');
for (const c of giftCards) console.log('  ' + c.createdAt + '  "' + c.label + '"  ' + tokens(c.amountCents) + ' Tokens  used ' + c.redemptions.length + 'x');
if (csvAt > 0 && process.argv[csvAt + 1]) {
  const rows = [['user', 'id', 'legacy_balance', ...Object.values(SOURCE)]];
  for (const [uid, p] of per) rows.push([name(uid), uid, tokens(p.balance), ...Object.values(SOURCE).map((k) => tokens(p.in[k] || 0))]);
  fs.writeFileSync(process.argv[csvAt + 1], rows.map((r) => r.map((x) => /^[=+\-@]/.test(String(x)) ? "'" + x : String(x)).join(',')).join('\n'));
  console.log('\nCSV written to ' + process.argv[csvAt + 1] + ' (the database file was not changed).');
}
console.log('\nNothing in the database was changed. Reclassifying any balance needs proof of payment and a separate, reviewed decision.');
