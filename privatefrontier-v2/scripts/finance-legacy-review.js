// Read-only review of Tokens that exist from before the finance system (owner decision 2).
// Usage: node scripts/finance-legacy-review.js <path to a db.json or an uncompressed backup>
// It never writes anything. It lists every credit that could have been sold for real money
// outside the website, so the owner can check them against PayPal, bank or Discord records.
// Until that check says otherwise, all of these Tokens stay Promotional (non-withdrawable).
const fs = require('fs');
const file = process.argv[2];
if (!file) { console.error('Usage: node scripts/finance-legacy-review.js <db.json>'); process.exit(1); }
const db = JSON.parse(fs.readFileSync(file, 'utf8'));
const name = (id) => (db.users || []).find((u) => u.id === id)?.username || id || 'system';
const tokens = (c) => (Number(c || 0) / 100).toFixed(2);
const MONEY_WORDS = /\b(paypal|paid|pay|payment|bought|buy|purchase|usd|dollar|\$|venmo|cash ?app|crypto|btc|eth|usdt|bank|transfer|robux|invoice)\b/i;

const requests = (db.tokenPurchaseRequests || []).filter((r) => r.status === 'approved');
const reqLedger = (db.ledger || []).filter((e) => e.type === 'test_purchase_credit');
const staff = (db.ledger || []).filter((e) => ['admin_adjustment', 'admin_credit', 'promo_grant'].includes(e.type) && Number(e.amountCents) > 0);
const suspicious = staff.filter((e) => MONEY_WORDS.test(String(e.note || '')));
const giftCards = (db.giftCards || []).filter((c) => !c.paid && (c.redemptions || []).length && MONEY_WORDS.test(String(c.label || '')));

console.log('TokenBlox legacy Token review (read-only) — ' + file);
console.log('Users: ' + (db.users || []).length + ' · ledger entries: ' + (db.ledger || []).length);
console.log('\n1. Approved Token requests (' + requests.length + ', ' + tokens(requests.reduce((s, r) => s + Number(r.amountCents || 0), 0)) + ' Tokens):');
for (const r of requests) console.log('  ' + (r.handledAt || r.createdAt) + '  @' + name(r.userId) + '  ' + tokens(r.amountCents) + ' Tokens  approved by @' + name(r.handledByUserId) + (r.referralCode ? '  ref ' + r.referralCode : '') + (r.decisionReason ? '  "' + r.decisionReason + '"' : ''));
console.log('   Ledger entries of type test_purchase_credit: ' + reqLedger.length + ' (' + tokens(reqLedger.reduce((s, e) => s + Number(e.amountCents || 0), 0)) + ' Tokens)');
console.log('\n2. Staff credits whose note mentions money or payment (' + suspicious.length + ' of ' + staff.length + '):');
for (const e of suspicious) console.log('  ' + e.createdAt + '  @' + name(e.userId) + '  ' + tokens(e.amountCents) + ' Tokens  by @' + name(e.actorUserId) + '  "' + e.note + '"  ' + e.id);
console.log('\n3. Redeemed staff gift cards whose label mentions money (' + giftCards.length + '):');
for (const c of giftCards) console.log('  ' + c.createdAt + '  "' + c.label + '"  ' + tokens(c.amountCents) + ' Tokens  used ' + c.redemptions.length + 'x');
console.log('\nNothing was changed. If any of these were paid for, keep the payment proof; reclassifying them needs a separate, reviewed decision.');
