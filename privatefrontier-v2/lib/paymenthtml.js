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
const STATUS = { created: 'Waiting for payment', captured: 'Paid, clearing', settled: 'Paid, clearing', cleared: 'Complete', disputed: 'Under dispute', dispute_won: 'Paid', refunded: 'Refunded', charged_back: 'Charged back', failed: 'Failed', cancelled: 'Cancelled' };

function orderPage(db, user, order, message = '') {
  const sandboxOn = require('./sandbox').on();
  const card = order.giftCardId ? (db.giftCards || []).find((c) => c.id === order.giftCardId) : null;
  const code = card && !card.disabledAt && !(card.redemptions || []).length ? require('./giftcards').decryptCode(card.codeEnc) : null;
  return base.layout({ title: 'Order', user, active: 'wallet', body: `<main class="app-shell wallet-shell">${notice(message)}<section class="page-head"><div><div class="eyebrow">ORDER</div><h1>${esc(order.status === 'captured' && order.instant ? 'Paid' : STATUS[order.status] || order.status)}</h1><p class="muted">${esc(order.kind === 'capital' ? 'Business deposit' : order.kind === 'product' ? order.productName || 'Product' : money(order.tokens) + (order.kind === 'giftcard' ? ' gift card' : ' Tokens'))} · ${esc(order.id)}</p></div></section>
    <section class="panel"><div class="panel-body">
      <table class="sec-table order-total"><tbody><tr><td>Price</td><td>${usd(order.priceCents)}</td></tr>${order.surchargeCents ? `<tr><td>Payment fee</td><td>${usd(order.surchargeCents)}</td></tr>` : ''}${order.taxCents ? `<tr><td>Tax</td><td>${usd(order.taxCents)}</td></tr>` : ''}<tr><th>Total</th><th>${usd(order.totalCents || order.priceCents)}</th></tr></tbody></table>
      ${order.status === 'created' ? '<p>We are waiting for the payment provider to confirm your payment. This page updates when it does; the browser saying "paid" is not enough on its own.</p>' : ''}
      ${order.status === 'created' && ['xsolla', 'paydo'].includes(order.provider) ? `<p><a class="button primary" href="/wallet/orders/${esc(order.id)}/pay">Continue to the secure payment page</a></p>` : ''}
      ${order.status === 'created' && sandboxOn && order.provider === 'testpay' ? `<div class="sandbox-pay"><p><b>Sandbox:</b> no real money moves. The test provider sends a signed payment event to TokenBlox, exactly like a real provider would.</p><form method="post" action="/wallet/orders/${esc(order.id)}/sandbox" class="fin-inline"><button class="primary" type="submit" name="action" value="pay">Pay ${usd(order.totalCents || order.priceCents)} with a test card</button><button class="secondary" type="submit" name="action" value="fail">Decline the test payment</button></form></div>` : ''}
      ${order.kind === 'tokens' && order.status === 'captured' ? `<p>${order.instant ? 'Your Tokens are in your wallet and ready to use.' : 'Your Tokens are in your wallet as "clearing" and become usable when the payment settles.'}</p>` : ''}
      ${order.kind === 'giftcard' ? (code ? `<p>Your gift card code (works once):</p><p class="fin-secret"><code>${esc(code)}</code></p>` : card ? `<p class="muted">Gift card ••••${esc(card.last4)}: ${card.disabledAt ? 'disabled' : 'already redeemed'}.</p>` : '') : ''}
      <a class="button secondary" href="/wallet">Back to the wallet</a></div></section></main>` });
}

module.exports = { orderPage };
