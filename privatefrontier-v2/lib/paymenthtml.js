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
// What the player sees as the order's state. An order they cancelled after its payment page opened
// stays watched (a payment already sent is still credited), but it reads as cancelled.
const statusOf = (o) => o.status === 'captured' && o.instant ? 'Paid' : o.status === 'created' && o.abandonedAt ? 'Cancelled by you' : STATUS[o.status] || o.status;
// "Cancel this payment": the player can start again at once (lib/payments.js abandonOrder).
const cancelForm = (o) => o.status === 'created' && !o.abandonedAt && o.provider === 'plisio' ? `<form method="post" action="/wallet/orders/${esc(o.id)}/cancel" class="order-cancel" data-confirm="Cancel this payment? If you already sent money to it, it is still added once it is confirmed. You can start a new payment straight away." data-confirm-label="Cancel payment"><button class="secondary" type="submit">Cancel this payment</button></form>` : '';

// Crypto (Plisio) invoice details: what Plisio reported (coin, network, amounts, fee,
// confirmations). Only the server's verified record is shown; Tokens are added only when
// lib/plisio.js has confirmed the payment with Plisio.
const CRYPTO_STATUS = { new: 'Waiting for your payment', pending: 'Payment seen, waiting for confirmations', 'pending internal': 'Confirmed, being processed by Plisio', completed: 'Paid', mismatch: 'Paid (more than the invoice)', expired: 'Expired', cancelled: 'Cancelled (no payment)', error: 'Error at Plisio', 'cancelled duplicate': 'Cancelled' };
function cryptoPanel(order) {
  const plisio = require('./plisio');
  const p = order.plisio || {}, k = plisio.coin(order.cryptoCoin) || {};
  const open = order.status === 'created' && !order.abandonedAt && plisio.openInvoice(order);
  const rows = [['Coin', k.label || order.cryptoCoin], ['Network', k.network || ''], ['Status', p.txnId ? (CRYPTO_STATUS[p.status] || p.status || 'Waiting') : 'Invoice not created yet'], ['To pay', p.invoiceTotalSum ? p.invoiceTotalSum + ' ' + (k.psys || '') : 'Shown on Plisio\'s page'], ['Received', p.received ? p.received + ' ' + (k.psys || '') : '—'], ['Plisio fee', p.fee?.status === 'ok' ? (p.fee.payer === 'none' ? 'None' : p.fee.commission + ' ' + (k.psys || '') + (p.fee.payer === 'client' ? ' · paid by you on top of the price (about ' + usd(p.fee.buyerFeeCents) + ')' : ' · paid by TokenBlox')) : p.commission ? p.commission + ' ' + (k.psys || '') : 'Shown on Plisio\'s page'], ['Confirmations', p.confirmations ?? '—'], ['Pay before', p.expiresAt ? base.localTime(p.expiresAt, 'datetime') : '—', Boolean(p.expiresAt)]];
  // Only the time cell is markup (made here); everything else, Plisio's figures included, is escaped.
  return `<dl class="crypto-invoice">${rows.map(([t, d, html]) => `<div><dt>${esc(t)}</dt><dd>${html ? d : esc(String(d))}</dd></div>`).join('')}</dl>
      ${order.status === 'created' && !order.abandonedAt && !p.txnId ? `<p><a class="button primary" href="/wallet/orders/${esc(order.id)}/pay">Continue to Plisio to pay in ${esc(k.label || 'crypto')}</a></p>` : ''}
      ${open ? `<p><a class="button primary" href="${esc(open)}" rel="noopener">Open the Plisio payment page</a></p>` : ''}
      <p class="muted">Send exactly the amount Plisio shows, on the ${esc(k.network || 'shown')} network only. A payment that is short is not accepted (the invoice expires and the money is returned by hand). Tokens are added once Plisio confirms the payment to TokenBlox, not when you return to this page.</p>
      ${p.review ? `<p class="error">${esc('Under review: ' + p.review)}</p>` : ''}
      ${owedText(order, k)}`;
}
// Crypto that Plisio received for the order but that was not added as Tokens (lib/plisio.js
// owedBack): what the player is told. It is returned by hand, never automatically.
function owedText(order, k) {
  return require('./plisio').owedOf(order).filter((x) => x.status !== 'applied').map((x) => {
    const what = x.amount + ' ' + x.coin;
    if (x.status === 'returned') return `<p>${esc(what + ' that was not used for this order was returned to you')} (${base.localTime(x.returned.at, 'datetime')}${esc(', transaction ' + x.returned.txid)}).</p>`;
    return `<p class="error">${esc(what + ' that Plisio received for this order was not added as Tokens (' + (require('./plisio').OWED_KINDS[x.kind] || 'not used for the order') + '). It is recorded as owed back to you and is returned by hand, not automatically: contact Support with order ' + order.id + ' and an address of your own on the ' + (x.coin === k.psys ? k.network : 'network you paid on') + ' to receive it.')}</p>`;
  }).join('');
}

function orderPage(db, user, order, message = '') {
  const sandboxOn = require('./sandbox').on();
  const card = order.giftCardId ? (db.giftCards || []).find((c) => c.id === order.giftCardId) : null;
  const code = card && !card.disabledAt && !(card.redemptions || []).length ? require('./giftcards').decryptCode(card.codeEnc) : null;
  return base.layout({ title: 'Order', user, active: 'wallet', body: `<main class="app-shell wallet-shell">${notice(message)}<section class="page-head"><div><div class="eyebrow">ORDER</div><h1>${esc(statusOf(order))}</h1><p class="muted">${esc(order.kind === 'capital' ? 'Business deposit' : order.kind === 'product' ? order.productName || 'Product' : money(order.tokens) + (order.kind === 'giftcard' ? ' gift card' : ' Tokens'))} · ${esc(order.id)}</p></div></section>
    <section class="panel"><div class="panel-body">
      <table class="sec-table order-total"><tbody><tr><td>Price</td><td>${usd(order.priceCents)}</td></tr>${order.surchargeCents ? `<tr><td>Payment fee</td><td>${usd(order.surchargeCents)}</td></tr>` : ''}${order.taxCents ? `<tr><td>Tax</td><td>${usd(order.taxCents)}</td></tr>` : ''}<tr><th>Total</th><th>${usd(order.totalCents || order.priceCents)}</th></tr></tbody></table>
      ${payments.RETIRED[order.provider] ? '' : order.status === 'created' && order.abandonedAt ? '<p>You cancelled this payment. If you had already sent money to it, it is still added to your wallet once the payment provider confirms it. You can start a new payment from the wallet at any time.</p>' : order.status === 'created' ? '<p>We are waiting for the payment provider to confirm your payment. This page updates when it does; the browser saying "paid" is not enough on its own.</p>' : ''}
      ${order.status === 'created' && payments.RETIRED[order.provider] ? `<p>${esc(payments.discontinued(order))}</p><p><a class="button secondary" href="/support">Contact Support</a></p>` : ''}
      ${order.provider === 'plisio' ? cryptoPanel(order) : ''}
      ${order.status === 'created' && sandboxOn && order.provider === 'testpay' ? `<div class="sandbox-pay"><p><b>Sandbox:</b> no real money moves. The test provider sends a signed payment event to TokenBlox, exactly like a real provider would.</p><form method="post" action="/wallet/orders/${esc(order.id)}/sandbox" class="fin-inline"><button class="primary" type="submit" name="action" value="pay">Pay ${usd(order.totalCents || order.priceCents)} with a test card</button><button class="secondary" type="submit" name="action" value="fail">Decline the test payment</button></form></div>` : ''}
      ${order.kind === 'tokens' && order.status === 'captured' ? `<p>${order.instant ? 'Your Tokens are in your wallet and ready to use.' : 'Your Tokens are in your wallet as "clearing" and become usable when the payment settles.'}</p>` : ''}
      ${order.kind === 'giftcard' ? (code ? `<p>Your gift card code (works once):</p><p class="fin-secret"><code>${esc(code)}</code></p>` : card ? `<p class="muted">Gift card ••••${esc(card.last4)}: ${card.disabledAt ? 'disabled' : 'already redeemed'}.</p>` : '') : ''}
      ${cancelForm(order)}
      <p class="order-links"><a class="button secondary" href="/wallet">Back to the wallet</a> <a class="button secondary" href="/wallet/orders">Your orders</a></p></div></section></main>` });
}

// The player's own purchases, newest first, with what TokenBlox knows about each payment. Opened
// from the checkout pop-up when a payment page did not open, so the player can see whether an
// order is still waiting for payment (or was paid) before starting another one.
// 'xsolla' and 'paydo' stay here only to name orders made before they were removed.
const METHOD = { xsolla: 'Card (Xsolla)', plisio: 'Crypto (Plisio)', paydo: 'Card (PayDo)', testpay: 'Test provider' };
function ordersPage(db, user) {
  const plisio = require('./plisio');
  const mine = (db.finance?.orders || []).filter((o) => o.userId === user.id && ['tokens', 'giftcard', 'product'].includes(o.kind)).slice().reverse().slice(0, 25);
  const what = (o) => o.kind === 'tokens' ? money(o.tokens || 0) + ' Tokens' : o.kind === 'giftcard' ? 'Gift card' : (o.productName || 'Purchase');
  const how = (o) => (METHOD[o.provider] || o.provider) + (o.provider === 'plisio' && o.cryptoCoin ? ' · ' + ((plisio.coin(o.cryptoCoin) || {}).psys || o.cryptoCoin) : '');
  const rows = mine.map((o) => `<tr><td>${base.localTime(o.createdAt, 'short')}</td><td>${esc(what(o))}</td><td>${esc(how(o))}</td><td>${esc(usd(o.totalCents || o.priceCents))}</td><td>${esc(statusOf(o))}</td><td><a href="/wallet/orders/${esc(o.id)}">View</a></td></tr>`).join('');
  return base.layout({ title: 'Your orders', user, active: 'wallet', body: `<main class="app-shell wallet-shell"><section class="page-head"><div><div class="eyebrow">WALLET</div><h1>Your orders</h1><p class="muted">"Waiting for payment" means the payment provider has not confirmed a payment for that order yet. If you paid and it still says so, wait a few minutes before trying again, or contact Support with the order.</p></div></section>
    <section class="panel"><div class="panel-body">${rows ? `<div class="table-wrap"><table class="sec-table"><thead><tr><th>Started</th><th>What</th><th>Method</th><th>Total</th><th>Status</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : '<p class="muted">You have not started any purchases yet.</p>'}
      <p><a class="button secondary" href="/wallet">Back to the wallet</a></p></div></section></main>` });
}

module.exports = { orderPage, ordersPage };
