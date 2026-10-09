// Test helpers for the backed economy (tests only, never used by the website).
// fundBusiness books verified, settled owner money (as a confirmed owner deposit through a
// payment provider would), so tests can create funded prizes, gift cards and grants.
const journal = require('../../lib/journal');
function fundBusiness(db, dollars) {
  const cents = Math.round(dollars * 100);
  return journal.post(db, { kind: 'test_owner_capital', lines: [{ account: 'provider:testpay:settled', currency: 'USD', amount: cents }, { account: 'equity:owner_capital', currency: 'USD', amount: -cents }] });
}
// Funds a staff member's grant budget from business money (as the owner would in Admin → Finance).
function fundStaff(db, staff, dollars) {
  const r = require('../../lib/economy').reserve(db, { key: 'staff:' + staff.id, amountCents: Math.round(dollars * 100), from: 'business', reason: 'test budget' });
  if (r.error) throw new Error(r.error);
  return r;
}
module.exports = { fundBusiness, fundStaff };
