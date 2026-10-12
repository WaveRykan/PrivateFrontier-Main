// Sandbox money mode routes (lib/sandbox.js). Development and preview only; every route here
// answers 404 when sandbox mode is off, and sandbox mode is always off in production.
//
// Player:
//   POST /wallet/orders/:id/sandbox      action=pay|fail   the test provider pays or declines
// Player (real routes, also used by a real provider later):
//   POST /wallet/verify                  identity check (sandbox: verified at once)
//   POST /wallet/payout-method           add or change the payout method (live too: the owner's
//                                        manual USDT payouts, PAYOUTS_MANUAL_USDT)
// Owner (Admin → Finance → Sandbox, owner with a fresh two-step code):
//   POST /admin/finance/sandbox/order    action=settle|refund|chargeback|dispute|dispute_won
//   POST /admin/finance/sandbox/payout   action=paid|failed
//
// Every money step is a correctly signed provider event passed through the real webhook
// handler, so the journal, reserves, holds, limits and duplicates behave exactly as they would
// with a live provider.
const sandbox = require('./sandbox');
const payments = require('./payments');
const cash = require('./cash');

async function handle(ctx) {
  const { req, res, pathname, db, saveDb, redirect, parseBody, requireUser } = ctx;
  if (req.method !== 'POST') return false;

  if (pathname === '/wallet/verify') {
    const auth = requireUser(req, res, db); if (!auth) return true;
    await parseBody(req);
    if (auth.user.kyc?.status === 'verified') return redirect(res, '/wallet?msg=' + encodeURIComponent('Your identity is already verified.') + '#real-money'), true;
    const r = sandbox.verifyIdentity(db, auth.user);
    if (!r.error) saveDb(db);
    return redirect(res, '/wallet?msg=' + encodeURIComponent(r.error || 'Identity verified. You will not be asked again.') + '#real-money'), true;
  }

  if (pathname === '/wallet/payout-method') {
    const auth = requireUser(req, res, db); if (!auth) return true;
    const body = await parseBody(req);
    // The player picks the method (USDT or Bitcoin) when more than one is switched on.
    const methods = cash.payoutMethods();
    const p = methods.find(([k]) => k === String(body.provider || '')) || (methods.length === 1 || !body.provider ? cash.payoutProvider() : null);
    if (!p) return redirect(res, '/wallet?msg=' + encodeURIComponent(methods.length ? 'Choose a payout method.' : 'Payout methods are not connected yet.') + '#real-money'), true;
    // A crypto address is typed twice: a typo there sends the money to someone else.
    if (p[1].accountProblem && String(body.account || '').trim() !== String(body.accountConfirm || '').trim()) return redirect(res, '/wallet?msg=' + encodeURIComponent('The two addresses do not match. Nothing was saved.') + '#real-money'), true;
    const r = cash.setPayoutDestination(db, auth.user, { provider: p[0], label: String(body.label || p[1].label || ''), account: String(body.account || '') });
    if (!r.error) saveDb(db);
    return redirect(res, '/wallet?msg=' + encodeURIComponent(r.error || (r.unchanged ? 'That payout method is already saved.' : 'Payout method saved.')) + '#real-money'), true;
  }

  const pay = pathname.match(/^\/wallet\/orders\/(ord_[a-f0-9]{16})\/sandbox$/);
  if (pay) {
    if (!sandbox.on()) return false;
    const auth = requireUser(req, res, db); if (!auth) return true;
    const body = await parseBody(req);
    const order = (db.finance?.orders || []).find((o) => o.id === pay[1]);
    if (!order || order.userId !== auth.user.id) return false;
    const back = (msg) => (redirect(res, '/wallet/orders/' + order.id + '?msg=' + encodeURIComponent(msg)), true);
    if (order.provider !== 'testpay' || order.status !== 'created') return back('This order is not waiting for a test payment.');
    const fail = body.action === 'fail';
    const r = sandbox.providerEvent(db, fail ? { type: 'failed', orderId: order.id } : { type: 'captured', orderId: order.id, txnId: 'sbx_tx_' + order.id.slice(4), amountCents: payments.totalOf(order) });
    saveDb(db);
    return back(r.status !== 200 ? r.message : fail ? 'The test payment was declined.' : 'Test payment confirmed by the provider.');
  }

  if (pathname === '/admin/finance/sandbox/order' || pathname === '/admin/finance/sandbox/payout') return ownerAction(ctx);
  return false;
}

// Owner sandbox tools: what the provider would do later (settle a payment, refund, dispute,
// confirm a payout). Same guards as the rest of Admin → Finance.
async function ownerAction(ctx) {
  const { req, res, pathname, db, saveDb, redirect, parseBody, requirePermission } = ctx;
  if (!sandbox.on()) return false;
  const auth = requirePermission(req, res, db, 'finance_view'); if (!auth) return true;
  const body = await parseBody(req);
  const back = (msg) => (redirect(res, '/admin/finance?msg=' + encodeURIComponent(msg) + '#sandbox'), true);
  const mfa = require('./mfa'), fa = require('./financeAdmin');
  if (!require('./roles').isOwner(auth.user)) return back('Only the owner can use the sandbox tools.');
  if (!mfa.enabled(auth.user)) return back('Set up two-step codes first.');
  if (!mfa.fresh(auth.session, fa.settings(db).mfaWindowMinutes)) return back('Enter your two-step code first.');

  if (pathname === '/admin/finance/sandbox/order') {
    const order = (db.finance?.orders || []).find((o) => o.id === String(body.orderId || ''));
    if (!order || order.provider !== 'testpay') return back('Test order not found.');
    const action = String(body.action || '');
    const total = payments.totalOf(order);
    const fee = Math.max(0, Math.min(total - 1, Math.round(Number(body.feeDollars || 0) * 100) || 0));
    const events = {
      settle: { type: 'settled', amountCents: total, feeCents: fee },
      refund: { type: 'refunded', amountCents: total },
      chargeback: { type: 'chargeback', amountCents: total, feeCents: 1500 },
      dispute: { type: 'dispute_opened' },
      dispute_won: { type: 'dispute_won' }
    };
    if (!events[action]) return back('Unknown sandbox action.');
    const r = sandbox.providerEvent(db, { orderId: order.id, ...events[action] });
    if (action === 'settle') payments.clearDue(db);
    saveDb(db);
    const ev = (db.finance.paymentEvents || []).slice(-1)[0];
    return back(r.status !== 200 ? r.message : ev?.result === 'applied' ? 'Test provider event applied: ' + action.replace('_', ' ') + '.' : 'The provider event was refused: ' + String(ev?.result || '').replace(/^refused: /, '') + '.');
  }

  const w = (db.finance?.withdrawals || []).find((x) => x.id === String(body.withdrawalId || ''));
  if (!w || !w.payoutRef) return back('That payout has not been sent to the test provider yet (payouts are sent every minute).');
  const paid = body.action === 'paid';
  const r = sandbox.providerEvent(db, { type: paid ? 'payout.paid' : 'payout.failed', orderId: w.id, txnId: w.payoutRef, destinationId: w.destinationId || null, amountCents: Number(w.payoutCents ?? w.amountCents) });
  saveDb(db);
  const ev = (db.finance.paymentEvents || []).slice(-1)[0];
  return back(r.status !== 200 ? r.message : ev?.result === 'applied' ? (paid ? 'Test payout confirmed as paid.' : 'Test payout marked failed; the money is back with the player.') : 'The payout event was refused: ' + String(ev?.result || '').replace(/^refused: /, '') + '.');
}

module.exports = { handle };
