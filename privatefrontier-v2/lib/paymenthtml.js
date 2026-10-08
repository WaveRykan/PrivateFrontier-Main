// Player pages for buying Tokens and seeing an order (phase F4).
const base = require('./html');
const payments = require('./payments');
const { money } = require('./store');

const esc = base.esc;
const usd = (c) => '$' + (Number(c || 0) / 100).toFixed(2);
function notice(message = '') {
  if (!message) return '';
  const bad = /\b(not|cannot|must|first|too many|hold)\b/i.test(message);
  return `<div class="${bad ? 'error' : 'success'}" role="${bad ? 'alert' : 'status'}">${esc(message)}</div>`;
}
const STATUS = { created: 'Waiting for payment', captured: 'Paid, clearing', settled: 'Paid, clearing', cleared: 'Complete', disputed: 'Under dispute', dispute_won: 'Paid', refunded: 'Refunded', charged_back: 'Charged back', failed: 'Failed', cancelled: 'Cancelled' };

function buyPage(db, user, open, message = '') {
  const pkgs = payments.packages(db);
  const providers = Object.entries(payments.PROVIDERS).filter(([, p]) => p.enabled() && (p.live || process.env.NODE_ENV !== 'production'));
  const body = !open
    ? `<section class="panel"><div class="panel-body"><h3>Buying Tokens is not available yet</h3><p class="muted">TokenBlox is in test mode: nothing on the website charges real money. Use a gift card or ask for Tokens on the wallet page.</p><a class="button secondary" href="/wallet">Back to the wallet</a></div></section>`
    : `<form class="panel buy-form" method="post" action="/wallet/buy"><div class="panel-body">
        <fieldset class="buy-packages"><legend>Package</legend>${pkgs.map((p, i) => `<label class="buy-package"><input type="radio" name="packageId" value="${esc(p.id)}"${i === 0 ? ' checked' : ''}><b>${esc(money(p.tokens))}</b>${p.bonusTokens ? `<em>+ ${esc(money(p.bonusTokens))} promotional bonus</em>` : ''}<span>${usd(p.priceCents)} USD</span></label>`).join('') || '<p class="muted">No packages are on sale.</p>'}</fieldset>
        <fieldset><legend>For</legend><label class="check-inline"><input type="radio" name="kind" value="tokens" checked> My wallet</label><label class="check-inline"><input type="radio" name="kind" value="giftcard"> A gift card code (single use)</label></fieldset>
        <fieldset><legend>Pay with</legend>${providers.map(([k, p], i) => `<label class="check-inline"><input type="radio" name="provider" value="${esc(k)}"${i === 0 ? ' checked' : ''}> ${esc(p.label)}</label>`).join('')}</fieldset>
        <ul class="buy-rules"><li>Purchased Tokens can be used on TokenBlox only. They <b>can't be withdrawn</b> or exchanged for money.</li><li>They arrive as "Purchased (clearing)" and become fully usable once the payment clears.</li><li>The price shown is the total. Your payment provider may add its own fees.</li></ul>
        <label class="check-inline"><input type="checkbox" name="acceptTerms" value="1" required> I accept the <a href="/terms/money/payments">payment and wallet terms</a>.</label>
        <button class="primary" type="submit">Continue to payment</button></div></form>`;
  return base.layout({ title: 'Buy Tokens', user, active: 'wallet', body: `<main class="app-shell wallet-shell">${notice(message)}<section class="page-head"><div><div class="eyebrow">WALLET</div><h1>Buy Tokens</h1></div></section>${body}</main>` });
}

function orderPage(db, user, order) {
  const card = order.giftCardId ? (db.giftCards || []).find((c) => c.id === order.giftCardId) : null;
  const code = card && !card.disabledAt && !(card.redemptions || []).length ? require('./giftcards').decryptCode(card.codeEnc) : null;
  return base.layout({ title: 'Order', user, active: 'wallet', body: `<main class="app-shell wallet-shell"><section class="page-head"><div><div class="eyebrow">ORDER</div><h1>${esc(STATUS[order.status] || order.status)}</h1><p class="muted">${esc(money(order.tokens))} for ${usd(order.priceCents)} · ${esc(order.id)}</p></div></section>
    <section class="panel"><div class="panel-body">
      ${order.status === 'created' ? '<p>We are waiting for the payment provider to confirm your payment. This page updates when it does; the browser saying "paid" is not enough on its own.</p>' : ''}
      ${order.kind === 'giftcard' ? (code ? `<p>Your gift card code (works once):</p><p class="fin-secret"><code>${esc(code)}</code></p>` : card ? `<p class="muted">Gift card ••••${esc(card.last4)}: ${card.disabledAt ? 'disabled' : 'already redeemed'}.</p>` : '') : ''}
      <a class="button secondary" href="/wallet">Back to the wallet</a></div></section></main>` });
}

module.exports = { buyPage, orderPage };
