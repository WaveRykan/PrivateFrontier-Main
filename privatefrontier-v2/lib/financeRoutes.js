// Routes for Admin → Finance (phase F3). Reading needs finance_view; every change needs the
// owner with a two-step code confirmed within the last few minutes.
const fa = require('./financeAdmin');
const mfa = require('./mfa');
const roles = require('./roles');
const views = require('./financehtml');

// Prices are never changed automatically: the owner is told when a package would lose money.
const profitNote = (est) => est.losing.length ? ' Warning: ' + est.losing.length + ' package/country combination' + (est.losing.length === 1 ? '' : 's') + ' would lose money at these prices (see Margins).' : '';

async function handle(ctx) {
  const { req, res, url, pathname, db, saveDb, send, redirect, parseBody, requirePermission } = ctx;
  if (!pathname.startsWith('/admin/finance')) return false;
  const back = (msg, hash = '') => (redirect(res, '/admin/finance?msg=' + encodeURIComponent(msg) + hash), true);

  // ---- two-step codes: every staff member (staff grants and owner decision changes need one too) ----
  if (pathname === '/admin/finance/two-step' || pathname.startsWith('/admin/finance/mfa/')) {
    const auth = ctx.requireAdmin(req, res, db); if (!auth) return true;
    if (req.method === 'GET') return pathname === '/admin/finance/two-step' ? (send(res, 200, views.twoStepPage(db, auth.user, auth.session, url.searchParams.get('msg') || '')), true) : false;
    if (req.method !== 'POST') return false;
    const body = await parseBody(req);
    // Staff without Finance (and the staff page itself) come back to the staff two-step page.
    const staffPage = !roles.can(db, auth.user, 'finance_view') || body.next === 'two-step';
    const next = staffPage ? 'two-step' : '';
    const mBack = (msg) => staffPage ? (redirect(res, '/admin/finance/two-step?msg=' + encodeURIComponent(msg)), true) : back(msg, '#mfa');
    if (pathname === '/admin/finance/mfa/start') {
      if (mfa.enabled(auth.user)) return mBack('Two-step codes are already on.');
      let setup;
      try { setup = mfa.beginSetup(auth.user); } catch (e) { return mBack(e.message); }
      saveDb(db);
      return send(res, 200, views.mfaSetupPage(auth.user, { ...setup, next })), true;
    }
    if (pathname === '/admin/finance/mfa/confirm') {
      const r = mfa.confirmSetup(auth.user, body.code);
      if (r.error) {
        saveDb(db);
        const secret = mfa.pendingSecret(auth.user);
        if (!secret) return mBack(r.error);
        return send(res, 400, views.mfaSetupPage(auth.user, { secret, uri: 'otpauth://totp/TokenBlox?secret=' + secret + '&issuer=TokenBlox&digits=6&period=30', next }, r.error)), true;
      }
      if (auth.session) auth.session.mfaAt = new Date().toISOString();
      ctx.audit(db, { actorUserId: auth.user.id, action: 'mfa_enabled', targetType: 'user', targetId: auth.user.id });
      // A security event (high) also reaches the owner's Discord, so a stolen session that sets up
      // codes does not go unnoticed.
      require('./security').logEvent(db, { type: 'mfa_enabled', severity: 'high', userId: auth.user.id, ip: require('./security').clientIp(req), detail: 'Two-step codes were switched on for @' + auth.user.username + '. If this was not you, sign out every session and contact support.' });
      ctx.logEvent(db, { type: 'mfa_enabled', severity: 'medium', userId: auth.user.id, detail: '@' + auth.user.username + ' turned on two-step codes.' });
      saveDb(db);
      return send(res, 200, views.mfaRecoveryPage(auth.user, r.recovery, staffPage ? '/admin/finance/two-step' : '/admin/finance')), true;
    }
    if (pathname === '/admin/finance/mfa/verify') {
      const r = mfa.verify(auth.user, auth.session, body.code);
      if (r.error) ctx.logEvent(db, { type: 'mfa_failed', severity: 'medium', userId: auth.user.id, detail: '@' + auth.user.username + ' typed a wrong two-step code.' });
      saveDb(db);
      return mBack(r.error || (r.how === 'recovery' ? 'Recovery code used (' + r.recoveryLeft + ' left). Set up a new phone soon.' : 'Code confirmed.'));
    }
    return false;
  }

  if (req.method === 'GET' && pathname === '/admin/finance') {
    const auth = requirePermission(req, res, db, 'finance_view'); if (!auth) return true;
    return send(res, 200, views.financePage(db, auth.user, auth.session, url.searchParams.get('msg') || '')), true;
  }
  // Owner check of the Xsolla setup (GET, so it may call Xsolla): configuration, every
  // package's catalog item, and where this request would be placed. No credential is shown.
  if (req.method === 'GET' && pathname === '/admin/finance/xsolla/check') {
    const auth = requirePermission(req, res, db, 'finance_view'); if (!auth) return true;
    if (!roles.isOwner(auth.user)) return back('Only the owner can run the Xsolla check.', '#providers');
    const report = await require('./xsolla').setupReport(db, auth.user, req);
    return send(res, 200, views.xsollaCheckPage(db, auth.user, report)), true;
  }
  // Owner checkout diagnostic (GET, so it may call Xsolla): six token requests, their answers
  // and what they mean. Creates only unpaid orders at Xsolla; charges nothing.
  if (req.method === 'GET' && pathname === '/admin/finance/xsolla/diagnose') {
    const auth = requirePermission(req, res, db, 'finance_view'); if (!auth) return true;
    if (!roles.isOwner(auth.user)) return back('Only the owner can run the Xsolla diagnostic.', '#providers');
    // It creates orders at Xsolla, so a link from another website must not start it.
    if (require('./security').crossSiteNavigation(req)) return back('Open the diagnostic from Admin → Finance.', '#providers');
    const report = await require('./xsolla').diagnose(db, auth.user, req);
    await require('./security').serialize(async () => { const db = require('./store').loadDb(); fa.ensure(db).xsollaDiagnostics = [...(fa.ensure(db).xsollaDiagnostics || []), { at: new Date().toISOString(), byUserId: auth.user.id, verdict: report.verdict, results: report.results }].slice(-10); saveDb(db); });
    return send(res, 200, views.xsollaDiagnosePage(db, auth.user, auth.session, report)), true;
  }
  // Owner-only player finance dashboard (Bonus Tokens, separate balances, adjustments).
  if (req.method === 'GET' && (pathname === '/admin/finance/players' || /^\/admin\/finance\/players\/usr_[a-zA-Z0-9]+$/.test(pathname))) {
    const auth = requirePermission(req, res, db, 'finance_view'); if (!auth) return true;
    if (!roles.isOwner(auth.user)) return back('Only the owner can open player finance.');
    const pv = require('./playerFinancehtml'), msg = url.searchParams.get('msg') || '';
    if (pathname === '/admin/finance/players') return send(res, 200, pv.playersPage(db, auth.user, auth.session, { q: url.searchParams.get('q') || '', message: msg })), true;
    const target = (db.users || []).find((u) => u.id === pathname.split('/').pop());
    if (!target) return back('Player not found.');
    return send(res, 200, pv.playerPage(db, auth.user, auth.session, target, msg)), true;
  }
  if (req.method !== 'POST') return false;
  const auth = requirePermission(req, res, db, 'finance_view'); if (!auth) return true;
  const body = await parseBody(req);
  const owner = roles.isOwner(auth.user);

  // Everything below changes money: a fresh code is required (owner and finance reviewers).
  const s = fa.settings(db);
  if (!mfa.enabled(auth.user)) return back('Set up two-step codes first.', '#mfa');
  if (!mfa.fresh(auth.session, s.mfaWindowMinutes)) return back('Enter your two-step code first.', '#mfa');

  // Withdrawal review (finance_withdrawal_review) and review holds (finance_risk).
  const wReview = pathname.match(/^\/admin\/finance\/withdrawals\/(wdr_[a-f0-9]{16})\/(approve|reject|hold)$/);
  if (wReview) {
    if (!owner && !roles.can(db, auth.user, 'finance_withdrawal_review')) return back('You cannot review withdrawals.', '#withdrawals');
    const r = require('./cash').review(db, auth.user, wReview[1], wReview[2], body.reason);
    if (!r.error) saveDb(db);
    return back(r.error || 'Withdrawal ' + r.withdrawal.status.replace(/_/g, ' ') + '.', '#withdrawals');
  }
  const pDecide = pathname.match(/^\/admin\/finance\/pending\/(pact_[a-f0-9]+)\/(approve|reject)$/);
  if (pDecide) {
    const r = fa.decidePending(db, auth.user, pDecide[1], pDecide[2] === 'approve', body.reason);
    if (!r.error) saveDb(db);
    return back(r.error || (pDecide[2] === 'approve' ? 'Approved. It runs when its waiting time ends.' : 'Rejected; it will not run.'), '#pending');
  }
  const hReview = pathname.match(/^\/admin\/finance\/holds\/(chold_[a-f0-9]{16})\/clear$/);
  if (hReview) {
    if (!owner && !roles.can(db, auth.user, 'finance_risk')) return back('You cannot clear review holds.', '#withdrawals');
    const r = require('./cash').clearReview(db, auth.user, hReview[1], body.reason);
    if (!r.error) saveDb(db);
    return back(r.error || 'Review cleared; the winnings release on schedule.', '#withdrawals');
  }
  // Payment holds: the owner lifts one with a reason (owner only; audited, security event);
  // the owner recovers an open exposure from the player's cleared Tokens.
  const holdBack = (msg, uid) => {
    const page = { analytics: '/admin/analytics/players/', players: '/admin/finance/players/' }[String(body.next || '')];
    if (!page || !/^usr_[a-zA-Z0-9]+$/.test(String(uid || ''))) return back(msg, '#payment-holds');
    return (redirect(res, page + uid + '?msg=' + encodeURIComponent(msg) + '#payment-holds'), true);
  };
  const pLift = pathname.match(/^\/admin\/finance\/payment-holds\/(hold_[a-f0-9]{16})\/lift$/);
  if (pLift) {
    const h = (db.finance?.holds || []).find((x) => x.id === pLift[1]);
    const r = require('./payments').liftHold(db, auth.user, pLift[1], body.reason, { ip: require('./security').clientIp(req) });
    if (!r.error) saveDb(db);
    return holdBack(r.error || 'Payment hold lifted. The player was told.', h?.userId);
  }
  const xRecover = pathname.match(/^\/admin\/finance\/exposures\/(exp_[a-f0-9]{16})\/recover$/);
  if (xRecover) {
    const x = (db.finance?.exposures || []).find((e) => e.id === xRecover[1]);
    const r = require('./payments').recoverExposure(db, auth.user, xRecover[1], body.reason);
    if (!r.error) saveDb(db);
    return holdBack(r.error || 'Took back ' + require('./store').money(r.tokens) + (r.exposure.resolvedAt ? '; nothing more is owed for that order.' : '; ' + require('./store').money(require('./payments').exposureOpenTokens(r.exposure)) + ' still owed.'), x?.userId);
  }
  if (!owner) return back('Only the owner can change finance.');

  // Plisio settlement: record a refund made by hand in Plisio, record an unclear fee, confirm a
  // withdrawal of unsettled money, or let a set-aside payment try again.
  const pSettle = pathname.match(/^\/admin\/finance\/plisio\/orders\/(ord_[a-f0-9]{16})\/(refund|fee|withdrawn|allow)$/);
  if (pSettle) {
    const plisio = require('./plisio'), [, oid, act] = pSettle;
    const r = act === 'refund' ? plisio.recordManualRefund(db, auth.user, oid, body.reason)
      : act === 'fee' ? plisio.resolveFee(db, auth.user, oid, body.fee, body.reason)
        : plisio.confirmSettlement(db, auth.user, oid, act, body.reason);
    if (!r.error) saveDb(db);
    const done = { refund: 'Refund recorded: the order\'s Tokens were taken back' + (r.exposure ? ' as far as possible; ' + require('./store').money(r.exposure.tokens) + ' is owed and the account is on hold.' : '.'), fee: 'Fee recorded. The payment can now settle.', withdrawn: 'Confirmed. The payment can settle without the balance check.', allow: 'That payment may settle again.' }[act];
    return back(r.error || done, '#plisio-settlement');
  }

  // Manual USDT payouts (owner + fresh two-step code, checked above): start an approved
  // withdrawal, then record the transaction (checked on Ethereum before it counts as paid), or record
  // that nothing was sent with a cancellation transaction (refunded only once Ethereum proves it;
  // without proof the money stays held).
  const mPay = pathname.match(/^\/admin\/finance\/payouts\/(wdr_[a-f0-9]{16})\/(start|confirm|fail)$/);
  if (mPay) {
    const cash = require('./cash'), [, wid, act] = mPay;
    const r = act === 'start' ? cash.startManualPayout(db, auth.user, wid)
      : act === 'confirm' ? cash.confirmManualPayout(db, auth.user, wid, { txHash: body.txHash, amountUsdt: body.amountUsdt, networkFee: body.networkFee, nonce: body.nonce })
        : cash.failManualPayout(db, auth.user, wid, body.reason, { cancelTxHash: body.cancelTxHash });
    if (!r.error) saveDb(db);
    const done = { start: 'Payout started: the player can no longer cancel it. Do not send anything yet: the payout check first reads the payout wallet\'s nonce from Ethereum (within a minute). Then the payout shows exactly what to send and with which nonce.', confirm: 'Transaction recorded. The payout is marked paid once the payout check finds it on Ethereum (successful, exactly ' + (r.withdrawal?.manualPayout?.amountUsdt || '') + ' USDT from the payout wallet to the player\'s address, ' + require('./usdtCheck').minConfirmations() + ' confirmations). It is checked every minute.', fail: '"Not sent" recorded. ' + (r.needsCancellation ? 'The money stays held: to refund it, send a cancellation (0 ETH from the payout wallet to itself, with the nonce shown) and record its hash here. "Not found" on Ethereum is never enough.' : 'The money goes back to the player once the cancellation is final on Ethereum and nothing was sent (at the earliest ' + Math.round(cash.notSentWaitMs() / 60000) + ' minutes after the first "not sent" request).') }[act];
    return back(r.error || done, '#payouts');
  }

  // Manual BTC payouts (owner + fresh two-step code, checked above; lib/btcPayout.js): start an
  // approved Bitcoin withdrawal, record the transaction id (checked on Bitcoin before it counts as
  // paid), "not sent" (never refunded automatically), or return a "not sent" payout to the player
  // (the owner's decision, only with fresh Bitcoin evidence and every safeguard in refundNotSent).
  const bPay = pathname.match(/^\/admin\/finance\/btc-payouts\/(wdr_[a-f0-9]{16})\/(start|confirm|fail|refund)$/);
  if (bPay) {
    const btcPayout = require('./btcPayout'), [, wid, act] = bPay;
    const r = act === 'start' ? btcPayout.start(db, auth.user, wid) : act === 'confirm' ? btcPayout.confirm(db, auth.user, wid, { txid: body.txid })
      : act === 'refund' ? btcPayout.refundNotSent(db, auth.user, wid, { sentence: body.sentence, reason: body.reason, evidence: body.evidence }) : btcPayout.fail(db, auth.user, wid, body.reason);
    if (!r.error) saveDb(db);
    const btcCheck = require('./btcCheck');
    const done = { start: r.preparing ? 'Payout started: the player can no longer cancel it. The BTC amount the player confirmed is older than ' + Math.round(btcCheck.rateLockMs() / 3600000) + ' hours, so the payout check prices it again (within a minute). Do not send anything until the payout shows the exact BTC amount.' : 'Payout started: the player can no longer cancel it. Send exactly the BTC amount shown from the payout wallet, then record the transaction id.', confirm: 'Transaction recorded. The payout is marked paid once both Bitcoin APIs show it with ' + btcCheck.minConfirmations() + ' confirmations, paying exactly the amount shown to the player\'s address from the payout wallet. It is checked every minute.', fail: '"Not sent" recorded. The money stays held. Nothing is returned automatically: once every coin the payout wallet held is spent with ' + btcCheck.minConfirmations() + ' confirmations (send everything in the payout wallet to its own address) and nothing reached the player, the payout waits for your decision. "Not found" is never enough.', refund: 'The money is back in the player\'s Real Money. Bitcoin to their address is watched for 30 days; if any arrives, their account is put on a payment hold and you are alerted.' }[act];
    return back(r.error || done, '#btc-payouts');
  }

  // Bonus Tokens and balance adjustments (owner + fresh two-step code, checked above).
  const toPlayer = (uid, msg) => (redirect(res, '/admin/finance/players/' + encodeURIComponent(uid) + '?msg=' + encodeURIComponent(msg)), true);
  if (pathname === '/admin/finance/promo') {
    const r = require('./promo').saveSettings(db, auth.user, body);
    if (!r.error) saveDb(db);
    return (redirect(res, '/admin/finance/players?msg=' + encodeURIComponent(r.error || 'Bonus Token rules saved.') + '#bonus-rules'), true);
  }
  const pMode = pathname.match(/^\/admin\/finance\/players\/(usr_[a-zA-Z0-9]+)\/promo-mode$/);
  if (pMode) {
    const target = (db.users || []).find((u) => u.id === pMode[1]);
    const r = require('./promo').setPlayerMode(db, auth.user, target, String(body.mode || ''), body.reason);
    if (!r.error) saveDb(db);
    return toPlayer(pMode[1], r.error || 'Bonus Token spending saved for this player.');
  }
  if (pathname === '/admin/finance/adjustments') {
    const r = require('./adjustments').create(db, auth.user, body);
    if (!r.error) saveDb(db);
    const a = r.adjustment;
    return toPlayer(String(body.userId || ''), r.error || (r.duplicate ? 'That adjustment was already applied.' : a.status === 'waiting' ? 'Adjustment waiting (big grant): see Admin → Finance → Pending.' : 'Adjustment applied.' + (a.owedCents ? ' ' + (a.owedCents / 100) + ' Tokens were already spent and are recorded as owed.' : '')));
  }
  const rev = pathname.match(/^\/admin\/finance\/adjustments\/(adj_[a-f0-9]+)\/reverse$/);
  if (rev) {
    const adjustments = require('./adjustments');
    const a = adjustments.list(db).find((x) => x.id === rev[1]);
    const done = body.requestKey && adjustments.list(db).find((x) => x.reversesId === rev[1] && x.requestKey === String(body.requestKey).slice(0, 64));
    if (done) return toPlayer(done.userId, 'That reversal was already applied.');
    const r = adjustments.reverse(db, auth.user, rev[1], body.reason, body.requestKey);
    if (!r.error) saveDb(db);
    return a ? toPlayer(a.userId, r.error || 'Adjustment reversed.') : back(r.error || 'Adjustment not found.');
  }

  if (pathname === '/admin/finance/settings') {
    const r = fa.saveSettings(db, auth.user, body);
    const lossNote = r.error ? '' : profitNote(require('./economy').checkPriceProfitability(db));
    if (!r.error) saveDb(db);
    return back(r.error || 'Financial settings saved.' + lossNote, '#settings');
  }
  if (pathname === '/admin/finance/switch') {
    const r = fa.saveSettings(db, auth.user, { realMoneyEnabled: body.realMoneyEnabled === '1' ? '1' : '0' });
    if (!r.error) saveDb(db);
    return back(r.error || (body.realMoneyEnabled === '1' ? 'Real money switched on.' : 'Real money switched off.'), '#launch');
  }
  if (pathname === '/admin/finance/xsolla/profile') {
    const r = fa.saveSettings(db, auth.user, { xsollaRequestProfile: String(body.profile || '') });
    if (!r.error) saveDb(db);
    return back(r.error || 'Xsolla checkout now uses: ' + require('./xsolla').REQUEST_PROFILES[body.profile].label + '.', '#providers');
  }
  if (pathname === '/admin/finance/token-sales') {
    const r = fa.saveSettings(db, auth.user, { tokenSalesEnabled: body.tokenSalesEnabled === '1' ? '1' : '0' });
    if (!r.error) saveDb(db);
    return back(r.error || (body.tokenSalesEnabled === '1' ? 'Token sales switched on.' : 'Token sales switched off.'), '#token-sales');
  }
  if (pathname === '/admin/finance/pause') {
    const r = fa.setEmergencyPause(db, auth.user, body.paused === '1', body.reason);
    if (!r.error) saveDb(db);
    return back(r.error || (body.paused === '1' ? 'Real-money activity paused.' : 'Real-money activity resumed.'), '#pause');
  }
  if (pathname === '/admin/finance/grants') {
    const name = String(body.username || '').trim().replace(/^@/, '').toLowerCase();
    const recipient = (db.users || []).find((u) => String(u.username || '').toLowerCase() === name);
    if (!recipient) return back('No player is called @' + name + '.', '#grants');
    const r = fa.grant(db, auth.user, { ...body, recipientId: recipient.id });
    if (!r.error) saveDb(db);
    return back(r.error || r.message, '#grants');
  }
  if (pathname === '/admin/finance/budgets') {
    const staff = (db.users || []).find((u) => u.id === String(body.staffId || '') && roles.isStaff(u) && !roles.isOwner(u));
    if (!staff) return back('Staff member not found.', '#budgets');
    const r = fa.setStaffBudget(db, auth.user, staff, body.daily, body.monthly);
    if (!r.error) saveDb(db);
    return back(r.error || 'Budget saved for @' + staff.username + '.', '#budgets');
  }
  if (pathname === '/admin/finance/budgets/fund' || pathname === '/admin/finance/budgets/return') {
    const staff = (db.users || []).find((u) => u.id === String(body.staffId || '') && roles.isStaff(u) && !roles.isOwner(u));
    if (!staff) return back('Staff member not found.', '#budgets');
    const r = pathname.endsWith('/fund') ? fa.fundStaffBudget(db, auth.user, staff, body.amount, body.reason) : fa.defundStaffBudget(db, auth.user, staff, body.reason || 'Budget returned');
    if (!r.error) saveDb(db);
    return back(r.error || (pathname.endsWith('/fund') ? 'Budget funded for @' + staff.username + '.' : 'Unused budget returned from @' + staff.username + '.'), '#budgets');
  }
  // Tax rules: only what the owner enters (after legal advice). TokenBlox never invents a rate.
  if (pathname === '/admin/finance/taxes') {
    const cc = String(body.country || '').trim().toUpperCase();
    const kind = ['vat', 'sales', 'withholding'].includes(body.kind) ? body.kind : null;
    const pct = Number(body.percent);
    const applies = ['tokens', 'giftcards', 'products'].filter((k) => body['applies_' + k] === '1');
    if (!/^[A-Z]{2}$/.test(cc) || !kind || !(pct > 0 && pct <= 50)) return back('A tax rule needs a 2-letter country, a type and a rate above 0% and up to 50%.', '#taxes');
    if (kind !== 'withholding' && !applies.length) return back('Choose what the tax applies to.', '#taxes');
    const before = fa.settings(db).taxRules;
    // Who collects it: the provider inside the price (VAT kept by Xsolla as merchant of record), the
    // provider on top at checkout, or TokenBlox on top at checkout (never with Xsolla).
    const collection = kind === 'withholding' ? null : ['provider_included', 'provider_added', 'tokenblox_added'].includes(body.collection) ? body.collection : 'tokenblox_added';
    const next = [...before.filter((r) => !(r.country === cc && r.kind === kind)), { country: cc, kind, basisPoints: Math.round(pct * 100), appliesTo: kind === 'withholding' ? [] : applies, ...(collection ? { collection } : {}), source: String(body.source || '').slice(0, 200), addedAt: new Date().toISOString(), addedBy: auth.user.id }];
    db.settings.finance = { ...(db.settings.finance || {}), taxRules: next };
    ctx.audit(db, { actorUserId: auth.user.id, action: 'finance_tax_rule_saved', targetType: 'settings', targetId: 'taxes', before, after: next });
    require('./economy').checkPriceProfitability(db);
    saveDb(db);
    return back('Tax rule saved for ' + cc + '.', '#taxes');
  }
  if (pathname === '/admin/finance/taxes/remove') {
    const before = fa.settings(db).taxRules;
    const next = before.filter((r) => !(r.country === String(body.country) && r.kind === String(body.kind)));
    db.settings.finance = { ...(db.settings.finance || {}), taxRules: next };
    ctx.audit(db, { actorUserId: auth.user.id, action: 'finance_tax_rule_removed', targetType: 'settings', targetId: 'taxes', before, after: next });
    saveDb(db);
    return back('Tax rule removed.', '#taxes');
  }
  // Owner pays business money in (only through a verified payment provider).
  if (pathname === '/admin/finance/capital') {
    // Xsolla sells catalog packages only, so business deposits use a provider that takes any
    // amount: Plisio when the owner picked a coin ("plisio:USDT" / "plisio:BTC"), else the first
    // other connected provider.
    const [picked, coin] = String(body.provider || '').split(':');
    const providerName = picked === 'plisio' ? 'plisio' : Object.keys(require('./payments').PROVIDERS).filter((k) => k !== 'xsolla' && k !== 'plisio').find((k) => require('./payments').provider(k)) || '';
    const r = require('./payments').createOrder(db, auth.user, { kind: 'capital', amountCents: Math.round(Number(body.amount) * 100), providerName, coin: coin || null, termsVersion: 'owner' });
    if (r.error) return back(r.error, '#position');
    saveDb(db);
    return redirect(res, r.url), true;
  }
  // Refund a provider payment (PayDo). Queued here; the PayDo job sends it once and applies
  // the refund only after PayDo accepts it.
  const orderRefund = pathname.match(/^\/admin\/finance\/orders\/(ord_[a-f0-9]{16})\/refund$/);
  if (orderRefund) {
    const order = (fa.ensure(db).orders || []).find((o) => o.id === orderRefund[1]);
    if (!order || !['paydo', 'xsolla'].includes(order.provider)) return back('Only PayDo and Xsolla orders are refunded from here.', '#orders');
    if (!['captured', 'settled', 'cleared'].includes(order.status) || !order.providerTxnId) return back('This order cannot be refunded now.', '#orders');
    if (order.refundRequest && ['queued', 'sending', 'sent', 'unknown'].includes(order.refundRequest.status)) return back('A refund for this order is already ' + order.refundRequest.status + '.', '#orders');
    const reason = String(body.reason || '').trim().slice(0, 300);
    if (reason.length < 5) return back('Write a reason (5 characters or more).', '#orders');
    order.refundRequest = { status: 'queued', byUserId: auth.user.id, reason, at: new Date().toISOString() };
    ctx.audit(db, { actorUserId: auth.user.id, action: 'payment_refund_requested', targetType: 'order', targetId: order.id, after: { reason } });
    saveDb(db);
    return back('Refund queued. It is sent to ' + (order.provider === 'xsolla' ? 'Xsolla within a minute and applied when Xsolla\'s signed refund webhook arrives.' : 'PayDo within a minute and applied when PayDo accepts it.'), '#orders');
  }
  // Xsolla payout report: captured Xsolla payments up to a date become settled money.
  // Xsolla payout: queued for verification with Xsolla (payout report + every transaction);
  // nothing counts as settled until that check passes (lib/xsolla.js sync).
  if (pathname === '/admin/finance/xsolla/settle') {
    const r = require('./xsolla').requestSettlement(db, auth.user, { payoutRef: body.payoutRef, fromIso: body.from, toIso: body.to });
    if (!r.error) saveDb(db);
    return back(r.error || 'Payout queued. TokenBlox checks it with Xsolla within a minute; only verified payments become settled.', '#providers');
  }
  const saleRefund = pathname.match(/^\/admin\/finance\/sales\/(sho_[a-f0-9]{16})\/refund$/);
  if (saleRefund) {
    const economy = require('./economy'), shop = require('./shop');
    const sale = economy.sales(db).find((o) => o.id === saleRefund[1]);
    const target = sale && (db.users || []).find((u) => u.id === sale.recipientId);
    const r = sale && sale.payWith === 'provider' ? { error: 'This sale was paid directly; refund it through the payment provider so the money really goes back.' } : economy.refundSale(db, auth.user, saleRefund[1], body.reason, (o) => { if (target && /^(item|vip)/.test(o.sku)) shop.revokeSku(db, target, o.sku, o); });
    if (!r.error) saveDb(db);
    return back(r.error || 'Sale refunded and its revenue reversed.', '#sales');
  }
  if (pathname === '/admin/finance/packages') {
    // Up to 6 rows: price ($), Tokens, bonus Tokens; empty rows are dropped.
    const rows = [];
    for (let i = 0; i < 6; i++) {
      if (!String(body['price' + i] || '').trim()) continue;
      rows.push({ id: body['id' + i], price: body['price' + i], tokens: body['tokens' + i], bonus: body['bonus' + i] || 0, active: body['active' + i] === '1', xsollaSku: body['sku' + i] || '' });
    }
    const r = require('./payments').setPackages(db, auth.user, rows);
    const lossNote = r.error ? '' : profitNote(require('./economy').checkPriceProfitability(db));
    if (!r.error) saveDb(db);
    return back(r.error || 'Packages saved.' + lossNote, '#packages');
  }
  const extra = pathname.match(/^\/admin\/finance\/giftcards\/(gft_[a-f0-9]+)\/extra$/);
  if (extra) {
    const card = (db.giftCards || []).find((c) => c.id === extra[1]);
    const r = require('./giftcards').addExtraValue(db, auth.user, card, body.totalTokens, { acknowledged: body.acknowledge === '1', reason: body.reason, mfaFresh: true });
    if (!r.error) saveDb(db);
    return back(r.error || 'Extra value added to the card, backed by business funds.', '#orders');
  }
  if (pathname === '/admin/finance/approvers') {
    const names = String(body.usernames || '').split(/[\s,]+/).map((x) => x.replace(/^@/, '').toLowerCase()).filter(Boolean);
    const ids = [];
    for (const n of names) { const u = (db.users || []).find((x) => String(x.username || '').toLowerCase() === n); if (!u) return back('No staff member is called @' + n + '.', '#pending'); ids.push(u.id); }
    const r = fa.setSecondApprovers(db, auth.user, ids);
    if (!r.error) saveDb(db);
    return back(r.error || (ids.length ? 'Independent approvers saved.' : 'Independent approval switched off.'), '#pending');
  }
  const cancel = pathname.match(/^\/admin\/finance\/pending\/(pact_[a-f0-9]+)\/cancel$/);
  if (cancel) {
    const r = fa.cancelPending(db, auth.user, cancel[1], body.reason);
    if (!r.error) saveDb(db);
    return back(r.error || 'Waiting grant cancelled.', '#pending');
  }
  return false;
}

module.exports = { handle };
