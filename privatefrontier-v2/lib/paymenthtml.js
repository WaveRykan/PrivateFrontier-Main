// Player pages for buying Tokens and seeing an order (phase F4).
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

// Buy Tokens: always shows the packages, prices and how to pay. While Token sales are not active
// (no approved live provider yet, or paused) the same form is shown disabled with the reason, so
// players see exactly what will be on sale. 1 Token = $1; the price is the package price.
const METHODS = ['Visa', 'Mastercard', 'PayPal', 'Apple Pay', 'Google Pay', 'Local methods'];
function gridCols(n) { return n <= 4 ? Math.max(1, n) : n % 4 === 0 ? 4 : n % 3 === 0 ? 3 : n === 5 ? 5 : 4; }
function buyPage(db, user, open, message = '') {
  const pkgs = payments.forSale(db);
  const providers = Object.entries(payments.PROVIDERS).filter(([, p]) => p.enabled() && (p.live || process.env.NODE_ENV !== 'production'));
  const paused = Boolean(require('./financeAdmin').settings(db).emergencyPause);
  const off = open ? '' : ' disabled';
  const reason = open ? '' : paused
    ? 'Purchases are paused for a moment. Nothing is charged while they are paused.'
    : 'Token purchases open as soon as our payment provider activates TokenBlox. Nothing can be charged until then.';
  const cols = gridCols(pkgs.length);
  const cards = pkgs.map((p, i) => `<label class="tb-buy-pkg"><input type="radio" name="packageId" value="${esc(p.id)}"${i === 0 ? ' checked' : ''}${off}><span class="tb-buy-pkg-coin">${base.tokenIcon('xl')}</span><b class="tb-buy-pkg-tokens">${esc(money(p.tokens))}</b>${p.bonusTokens ? `<em>+ ${esc(money(p.bonusTokens))} bonus</em>` : '<em class="tb-buy-pkg-none">&nbsp;</em>'}<span class="tb-buy-pkg-price">${usd(p.priceCents)}${payments.packageFeeCents(db, p) ? `<small>incl. ${usd(payments.packageFeeCents(db, p))} fee</small>` : ''}</span></label>`).join('');
  const payWith = providers.length > 1
    ? `<div class="tb-buy-choice">${providers.map(([k, p], i) => `<label class="seg-opt"><input type="radio" name="provider" value="${esc(k)}"${i === 0 ? ' checked' : ''}${off}><span>${esc(p.label)}</span></label>`).join('')}</div>`
    : providers.length === 1 ? `<input type="hidden" name="provider" value="${esc(providers[0][0])}"><p class="tb-buy-line">${esc(providers[0][1].label)}</p>` : '<p class="tb-buy-line">Secure checkout by Xsolla</p>';
  const body = `<form class="panel tb-buy" method="post" action="/wallet/buy"><div class="panel-body">
      ${reason ? `<div class="tb-buy-closed" role="status"><b>Not on sale yet</b><span>${esc(reason)}</span></div>` : ''}
      <section class="tb-buy-step"><h3>1. Choose a package</h3><div class="tb-buy-grid" style="--cols:${cols}">${cards || '<p class="muted">No packages are on sale.</p>'}</div><p class="tb-buy-rate">1 Token = $1 USD of value. The fee on each package is what you pay above the Tokens' value.</p></section>
      <section class="tb-buy-step"><h3>2. For</h3><div class="tb-buy-choice"><label class="seg-opt"><input type="radio" name="kind" value="tokens" checked${off}><span>My wallet</span></label><label class="seg-opt"><input type="radio" name="kind" value="giftcard"${off}><span>A gift card code</span></label></div></section>
      <section class="tb-buy-step"><h3>3. Pay</h3>${payWith}<ul class="tb-buy-methods" aria-label="Payment methods">${METHODS.map((m) => `<li>${esc(m)}</li>`).join('')}</ul><p class="tb-buy-note">The secure payment page shows the methods available in your country. Card details never reach TokenBlox.</p></section>
      <ul class="tb-buy-rules"><li>Tokens are added only after the payment provider confirms the payment to TokenBlox.</li><li>Tokens are used on TokenBlox only and can't be withdrawn or exchanged for money.</li><li>Any payment fee or tax is shown before you pay. Where the payment provider charges VAT or sales tax, it shows it at checkout and it is never added twice.</li></ul>
      <label class="check-inline"><input type="checkbox" name="acceptTerms" value="1" required${off}><span>I accept the <a href="/terms/money/payments">payment and wallet terms</a>.</span></label>
      <button class="primary big tb-buy-submit" type="submit"${off}>${open ? 'Continue to secure payment' : 'Not on sale yet'}</button>
    </div></form>`;
  return base.layout({ title: 'Buy Tokens', user, active: 'wallet', body: `<main class="app-shell wallet-shell">${notice(message)}<section class="page-head"><div><div class="eyebrow">WALLET</div><h1>Buy Tokens</h1></div><a class="button ghost small" href="/wallet">← Wallet</a></section>${body}</main>` });
}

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

module.exports = { buyPage, orderPage };
