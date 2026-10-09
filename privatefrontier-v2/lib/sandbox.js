// Sandbox money mode (development and preview only).
//
// TOKENBLOX_SANDBOX=1 together with the test payment provider (TESTPAY_WEBHOOK_SECRET) lets the
// whole money flow run end-to-end with test money: buy → play → win → withdraw. It is refused
// whenever NODE_ENV=production, and every page shows a SANDBOX banner while it is on.
//
// Nothing here fakes a result: every payment, payout and identity step still goes through the
// same code as a real provider would (signed webhooks, the journal, reserves, holds, limits).
// The only differences are that the launch checklist, country rules and the external identity
// check are replaced by test equivalents, and the "provider" is the test provider.
const crypto = require('crypto');

function on() {
  if (process.env.NODE_ENV === 'production') return false;
  if (process.env.TOKENBLOX_SANDBOX !== '1') return false;
  // The test provider, or Xsolla in its sandbox (test payments only).
  const x = require('./xsolla');
  return Boolean(require('./payments').provider('testpay')) || (x.config().sandbox && x.configured());
}

// Sends a correctly signed test-provider event through the real webhook handler, exactly as the
// provider would. Returns the handler's answer.
function providerEvent(db, body) {
  if (!on()) return { status: 403, message: 'Sandbox mode is off.' };
  const raw = JSON.stringify({ id: 'sbx_' + crypto.randomBytes(8).toString('hex'), currency: 'USD', ...body });
  const t = Math.floor(Date.now() / 1000);
  const sig = crypto.createHmac('sha256', String(process.env.TESTPAY_WEBHOOK_SECRET)).update(t + '.' + raw).digest('hex');
  return require('./payments').receiveWebhook(db, 'testpay', raw, { 'x-testpay-signature': 't=' + t + ',v1=' + sig });
}

// The test identity check: verifies at once (a real provider does this in the background).
function verifyIdentity(db, user) {
  if (!on()) return { error: 'Identity checks are not connected yet.' };
  user.kyc = { status: 'verified', provider: 'sandbox', verifiedAt: new Date().toISOString() };
  require('./store').audit(db, { actorUserId: user.id, action: 'kyc_verified', targetType: 'user', targetId: user.id, after: { provider: 'sandbox' } });
  return { ok: true };
}

module.exports = { on, providerEvent, verifyIdentity };
