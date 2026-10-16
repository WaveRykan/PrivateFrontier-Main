// Player page for an order (phase F4). Tokens are bought in the Wallet pop-up (lib/v9html.js tokenPopup).
const base = require('./html');
const payments = require('./payments');
const { money } = require('./store');

const esc = base.esc;
const usd = (c) => '$' + (Number(c || 0) / 100).toFixed(2);
function notice(message = '') {
  if (!message) return '';
  const bad = /\b(not|cannot|must|first|too many|hold|declined|refused)\b/i.test(message);
  return `<div class="${bad ? 'error' : 'success'}" role="${bad ? 'alert' : 'status'}">${esc(message)}</div>`;
}
const STATUS = { created: 'Waiting for payment', captured: 'Paid, pending final confirmation', settled: 'Paid, pending final confirmation', cleared: 'Complete', disputed: 'Under dispute', dispute_won: 'Paid', refunded: 'Refunded', charged_back: 'Payment reversed', failed: 'Failed', cancelled: 'Cancelled' };
// A payment TokenBlox is checking before anything is added (held, or set aside for a review). The
// player is told only that it is being reviewed, never the internal reason.
const REVIEW_TEXT = 'Your payment is being reviewed. Contact Support if you need assistance.';
function underReview(o) {
  if (o.status !== 'created' || o.provider !== 'nowpayments') return false;
  if (o.nowpayments?.shortfallHold?.status === 'open') return true;
  return require('./nowpayments').paymentsOf(o).some((p) => p.review && !(o.nowpayments.owedBack || []).some((x) => x.paymentId === p.id));
}
// What the player sees as the order's state. "Tokens added" only once they really were: a Token
// order is credited when it is paid (captured), as usable Tokens when the payment was final at once
// (instant), otherwise as Pending Tokens that are not usable yet. An order they cancelled after its
// payment page opened stays watched (a payment already sent is still credited), but it reads as
// cancelled.
function statusOf(o) {
  const tokens = o.kind === 'tokens';
  if (underReview(o)) return 'Being reviewed';
  if (o.status === 'created' && o.abandonedAt) return 'Cancelled by you';
  if (tokens && (o.status === 'captured' || o.status === 'settled')) return o.instant ? 'Paid – Tokens added' : 'Paid – Tokens added (pending, not usable yet)';
  if (tokens && o.status === 'cleared') return 'Complete – Tokens available';
  return STATUS[o.status] || o.status;
}
// "Cancel this payment": the player can start again at once (lib/payments.js abandonOrder).
const cancelForm = (o) => o.status === 'created' && !o.abandonedAt && o.provider === 'nowpayments' ? `<form method="post" action="/wallet/orders/${esc(o.id)}/cancel" class="order-cancel" data-confirm="Cancel this payment? If you already sent money to it, it is still added once it is confirmed. You can start a new payment straight away." data-confirm-label="Cancel payment"><button class="secondary" type="submit">Cancel this payment</button></form>` : '';

// Crypto (NOWPayments) payment details: what NOWPayments reported (coin, network, amounts, status).
// Only the server's verified record is shown; Tokens are added only when lib/nowpayments.js has
// confirmed the payment with NOWPayments' API. The buyer pays every fee (owner decision, October
// 2026): before NOWPayments' page opens this shows the price, its value in the coin (NOWPayments'
// estimate, without fees) and that NOWPayments' service fee and the network fees come on top; once
// NOWPayments has made the payment, the exact total to send and the fees in it.
const CRYPTO_STATUS = { waiting: 'Waiting for your payment', confirming: 'Payment seen, waiting for confirmations', confirmed: 'Confirmed on the network, being processed', sending: 'Confirmed, being processed', partially_paid: 'Partly paid (not enough)', finished: 'Paid', failed: 'Failed', refunded: 'Refunded to you', expired: 'Expired (no payment in time)' };
function cryptoPanel(order) {
  const np = require('./nowpayments');
  const n = order.nowpayments || {}, k = np.coin(order.cryptoCoin) || {};
  const open = order.status === 'created' && !order.abandonedAt && np.openInvoice(order);
  const pays = np.paymentsOf(order);
  const p = pays.find((x) => x.id === n.creditedPaymentId) || pays[pays.length - 1] || {};
  const total = Number(order.totalCents || order.priceCents);
  const price = np.units(n.estimate?.amount), asked = np.units(p.payAmount);
  const fee = price !== null && asked !== null && asked > price ? asked - price : null;
  const approx = (u) => (price && price > 0n ? ' (about ' + usd(Number(BigInt(total) * u / price)) + ')' : '');
  const what = order.kind === 'capital' ? 'a business deposit of ' + usd(order.priceCents) : money(order.tokens) + (order.bonusTokens ? ' + ' + money(order.bonusTokens) + ' extra' : '');
  const rows = [
    ['You get', what],
    ['Price', usd(total)],
    ['Price in ' + (k.unit || 'crypto'), price !== null ? np.unitsText(price) + ' ' + (k.unit || '') + ' (NOWPayments\' estimate, before fees)' : 'Shown on NOWPayments\' page'],
    ['Fees (paid by you)', fee !== null ? np.unitsText(fee) + ' ' + (k.unit || '') + approx(fee) + ': NOWPayments\' service fee and the network fees' : 'Added on top of the price: NOWPayments\' service fee and the network fees. NOWPayments shows the exact amount on its payment page before you send.'],
    ['Total to send', asked !== null ? p.payAmount + ' ' + (k.unit || '') + ' (price plus fees)' : 'Shown on NOWPayments\' page before you pay, locked for 10 minutes'],
    ['Payment provider', 'NOWPayments (our cryptocurrency payment provider)'],
    ['Coin', k.label || order.cryptoCoin || ''],
    ['Network', k.network || ''],
    ['Status', underReview(order) ? 'Being reviewed' : n.invoiceId ? (p.status ? CRYPTO_STATUS[p.status] || p.status : 'Waiting for your payment') : 'Payment page not created yet'],
    ['Received', p.actuallyPaid ? p.actuallyPaid + ' ' + (k.unit || '') : '—']
  ];
  return `<dl class="crypto-invoice">${rows.map(([t, d]) => `<div><dt>${esc(t)}</dt><dd>${esc(String(d))}</dd></div>`).join('')}</dl>
      ${order.status === 'created' && !order.abandonedAt && !n.invoiceId ? `<p><a class="button primary" href="/wallet/orders/${esc(order.id)}/pay">Continue to NOWPayments to pay in ${esc(k.label || 'crypto')}</a></p>` : ''}
      ${open ? `<p><a class="button primary" href="/wallet/orders/${esc(order.id)}/pay">Continue to NOWPayments to pay</a></p>` : ''}
      <p class="muted">You pay the price plus every fee: NOWPayments' service fee and the network fees. Send exactly the total NOWPayments shows, on the ${esc(k.network || 'network shown')} only, while its price is locked; if your wallet or exchange takes its own fee when sending, add it, because a payment that is short of the total buys no Tokens (the money is returned by hand). You get exactly ${esc(what)}. Tokens are added once NOWPayments confirms the payment to TokenBlox, not when you return to this page.</p>
      ${owedText(order, k, np.owedOf(order), np.OWED_KINDS, 'received')}`;
}
// A Plisio order (Plisio was removed, October 2026): what is known about it, read only.
function plisioPanel(order) {
  const ph = require('./plisioHistory');
  const p = order.plisio || {}, k = ph.coin(order.cryptoCoin) || {};
  const rows = [['Coin', k.label || order.cryptoCoin || '—'], ['Network', k.network || '—'], ['Received', p.received ? p.received + ' ' + (k.psys || '') : '—']];
  return `<dl class="crypto-invoice">${rows.map(([t, d]) => `<div><dt>${esc(t)}</dt><dd>${esc(String(d))}</dd></div>`).join('')}</dl>
      ${owedText(order, k, ph.owedOf(order), ph.OWED_KINDS, 'received')}`;
}
// Crypto received for the order but not added as Tokens (owedBack): what the player is told. It
// is returned by hand, never automatically.
function owedText(order, k, list, kinds, verb) {
  return list.filter((x) => x.status !== 'applied' && x.status !== 'replaced').map((x) => {
    const sk = require('./nowpayments').coin(x.coin);
    const what = x.amount + ' ' + (sk ? sk.unit + ' on the ' + sk.network : x.coin);
    if (x.status === 'returned') return `<p>${esc(what + ' that was not used for this order was returned to you')} (${base.localTime(x.returned.at, 'datetime')}${esc(', transaction ' + x.returned.txid)}).</p>`;
    return `<p class="error">${esc(what + ' ' + verb + ' for this order was not added as Tokens (' + (kinds[x.kind] || 'not used for the order') + '). It is recorded as owed back to you and is returned by hand, not automatically: contact Support with order ' + order.id + ' and an address of your own on the ' + (x.coin === (k.id || k.psys) ? k.network : 'network you paid on') + ' to receive it.')}</p>`;
  }).join('');
}

function orderPage(db, user, order, message = '') {
  const sandboxOn = require('./sandbox').on();
  const card = order.giftCardId ? (db.giftCards || []).find((c) => c.id === order.giftCardId) : null;
  const code = card && !card.disabledAt && !(card.redemptions || []).length ? require('./giftcards').decryptCode(card.codeEnc) : null;
  return base.layout({ title: 'Order', user, active: 'wallet', body: `<main class="app-shell wallet-shell">${notice(message)}<section class="page-head"><div><div class="eyebrow">ORDER</div><h1>${esc(statusOf(order))}</h1><p class="muted">${esc(order.kind === 'capital' ? 'Business deposit' : order.kind === 'product' ? order.productName || 'Product' : money(order.tokens) + (order.kind === 'giftcard' ? ' gift card' : ' Tokens'))} · ${esc(order.id)}</p></div></section>
    <section class="panel"><div class="panel-body">
      <table class="sec-table order-total"><tbody><tr><td>Price</td><td>${usd(order.priceCents)}</td></tr>${order.surchargeCents ? `<tr><td>Payment fee</td><td>${usd(order.surchargeCents)}</td></tr>` : ''}${order.taxCents ? `<tr><td>Tax</td><td>${usd(order.taxCents)}</td></tr>` : ''}<tr><th>${order.provider === 'nowpayments' ? 'Order total (crypto fees are added on top)' : 'Total'}</th><th>${usd(order.totalCents || order.priceCents)}</th></tr>${order.kind === 'tokens' && ['captured', 'settled', 'cleared', 'dispute_won'].includes(order.status) ? `<tr><td>Tokens added</td><td>${esc(money(order.tokens) + (order.bonusTokens ? ' + ' + money(order.bonusTokens) + ' extra' : ''))}</td></tr>` : ''}</tbody></table>
      ${underReview(order) ? `<div class="notice-bar" role="status"><b>BEING REVIEWED</b><span>${esc(REVIEW_TEXT)}</span></div>` : ''}
      ${payments.RETIRED[order.provider] ? '' : order.status === 'created' && order.abandonedAt ? '<p>You cancelled this payment. If you had already sent money to it, it is still added to your wallet once the payment provider confirms it. You can start a new payment from the wallet at any time.</p>' : order.status === 'created' ? '<p>We are waiting for the payment provider to confirm your payment. This page updates when it does; the browser saying "paid" is not enough on its own.</p>' : ''}
      ${order.status === 'created' && payments.RETIRED[order.provider] ? `<p>${esc(payments.discontinued(order))}</p><p><a class="button secondary" href="/support">Contact Support</a></p>` : ''}
      ${order.provider === 'nowpayments' ? cryptoPanel(order) : order.provider === 'plisio' ? plisioPanel(order) : ''}
      ${order.status === 'created' && sandboxOn && order.provider === 'testpay' ? `<div class="sandbox-pay"><p><b>Sandbox:</b> no real money moves. The test provider sends a signed payment event to TokenBlox, exactly like a real provider would.</p><form method="post" action="/wallet/orders/${esc(order.id)}/sandbox" class="fin-inline"><button class="primary" type="submit" name="action" value="pay">Pay ${usd(order.totalCents || order.priceCents)} with a test card</button><button class="secondary" type="submit" name="action" value="fail">Decline the test payment</button></form></div>` : ''}
      ${order.kind === 'tokens' && (order.status === 'captured' || order.status === 'settled') ? `<p>${order.instant ? 'Your Tokens are in your wallet and ready to use.' : 'Your Tokens are in your wallet as Pending: they are backed, but not usable yet. They become available once the payment is final.'}</p>` : ''}
      ${order.status === 'failed' ? '<p>This payment did not complete, so nothing was added. If you sent money for it, contact Support with the order number.</p>' : ''}
      ${order.kind === 'giftcard' ? (code ? `<p>Your gift card code (works once):</p><p class="fin-secret"><code>${esc(code)}</code></p>` : card ? `<p class="muted">Gift card ••••${esc(card.last4)}: ${card.disabledAt ? 'disabled' : 'already redeemed'}.</p>` : '') : ''}
      ${cancelForm(order)}
      <p class="muted">Refunds, chargebacks and what happens to Tokens from a reversed payment: see the <a href="/terms/money/payments">payment terms</a>. Questions about this order? <a href="/support">Contact Support</a> with ${esc(order.id)}.</p>
      <p class="order-links"><a class="button secondary" href="/wallet">Back to the wallet</a> <a class="button secondary" href="/wallet/orders">Your orders</a></p></div></section></main>` });
}

// The player's own purchases, newest first, with what TokenBlox knows about each payment. Opened
// from the checkout pop-up when a payment page did not open, so the player can see whether an
// order is still waiting for payment (or was paid) before starting another one.
// 'xsolla', 'paydo' and 'plisio' stay here only to name orders made before they were removed.
const METHOD = { xsolla: 'Card (Xsolla)', plisio: 'Crypto (Plisio)', paydo: 'Card (PayDo)', nowpayments: 'Crypto (NOWPayments)', testpay: 'Test provider' };
function ordersPage(db, user) {
  const mine = (db.finance?.orders || []).filter((o) => o.userId === user.id && ['tokens', 'giftcard', 'product'].includes(o.kind)).slice().reverse().slice(0, 25);
  const what = (o) => o.kind === 'tokens' ? money(o.tokens || 0) + ' Tokens' : o.kind === 'giftcard' ? 'Gift card' : (o.productName || 'Purchase');
  const coinName = (o) => (o.provider === 'nowpayments' ? require('./nowpayments').coin(o.cryptoCoin)?.label : require('./plisioHistory').coin(o.cryptoCoin)?.label) || o.cryptoCoin;
  const how = (o) => (METHOD[o.provider] || o.provider) + (['nowpayments', 'plisio'].includes(o.provider) && o.cryptoCoin ? ' · ' + coinName(o) : '');
  const rows = mine.map((o) => `<tr><td>${base.localTime(o.createdAt, 'short')}</td><td>${esc(what(o))}</td><td>${esc(how(o))}</td><td>${esc(usd(o.totalCents || o.priceCents))}</td><td>${esc(statusOf(o))}</td><td><a href="/wallet/orders/${esc(o.id)}">View</a></td></tr>`).join('');
  return base.layout({ title: 'Your orders', user, active: 'wallet', body: `<main class="app-shell wallet-shell"><section class="page-head"><div><div class="eyebrow">WALLET</div><h1>Your orders</h1><p class="muted">"Waiting for payment" means the payment provider has not confirmed a payment for that order yet. If you paid and it still says so, wait a few minutes before trying again, or contact Support with the order.</p></div></section>
    <section class="panel"><div class="panel-body">${rows ? `<div class="table-wrap"><table class="sec-table"><thead><tr><th>Started</th><th>What</th><th>Method</th><th>Total</th><th>Status</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : '<p class="muted">You have not started any purchases yet.</p>'}
      <p><a class="button secondary" href="/wallet">Back to the wallet</a></p></div></section></main>` });
}

module.exports = { orderPage, ordersPage };
