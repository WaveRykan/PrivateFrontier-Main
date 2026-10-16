// Versioned money terms (docs/financial/FINANCIAL_SYSTEM.md section 10, phase F7). The player
// accepts the relevant document before a money action: payments (buying Tokens and gift cards),
// cash (cash-prize matches) and withdrawals. Each acceptance is kept: who, which document,
// which version and its content hash, when, and the public address it came from.
//
// Owner decision (October 2026): players no longer see a draft notice or review markers. The
// sections a lawyer should still look at carry their note as a third, server-only item, listed by
// lawyerItems(); it is never shown to players and is not part of the accepted text's hash.
const crypto = require('crypto');
const { id, now } = require('./store');

const P = (t) => '<p>' + t + '</p>';
const DOCS = {
  payments: {
    version: '2026-10-16',
    title: 'Payments, Tokens and gift cards',
    sections: [
      ['What Tokens are', P('Tokens are a currency for use on TokenBlox only. TokenBlox sells them at a fixed price: <b>1 Token = $1</b>, and every Token it sells or gives out is backed by $1 of money (Legacy Tokens and Bonus Tokens are the exceptions, see below). A Token\'s fixed purchase price does not make every Token balance cash-redeemable: Tokens are not a bank deposit, earn no interest, and <b>cannot be withdrawn, sold or exchanged for money or cryptocurrency</b>. You can spend them on TokenBlox, including on third-party gift cards (see "Gift card store" below). Only Real Money can be withdrawn: cash-prize winnings and Real Money TokenBlox awards you.'), 'review'],
      ['Buying Tokens', P('Prices, the number of Tokens and any fees are shown before you pay. TokenBlox uses NOWPayments as its cryptocurrency payment provider for supported cryptocurrency purchases. The supported cryptocurrencies are Bitcoin (BTC) on the Bitcoin network, Tether (USDT) on the Ethereum network (ERC-20), and Solana (SOL), USD Coin (USDC) and Tether (USDT) on the Solana network. Each option is one coin on one network: send it only on the network shown, because a payment sent on another network or in another coin is not credited. You pay on NOWPayments\' payment page, and your payment is also subject to NOWPayments\' terms and to the requirements of the network you pay on (for example confirmations, a minimum amount, and sending the exact amount on the right network while the price shown is locked). You pay every cryptocurrency payment fee: NOWPayments\' service fee and the network fees are added on top of the price, and the total you have to send (price plus fees) is shown before you pay. A fee your own wallet or exchange takes when sending is yours too: the amount that arrives must be the full total. You always receive exactly the Tokens of the package you chose (1 Token = $1); fees never reduce them. Card and other payment methods are not available yet.') + P('Your Tokens are added only after the payment is confirmed, and only once for each order. They show as "Pending" (backed, but not usable yet) until the payment is final, and then as "Available". A payment that is short, late, sent twice or more than the amount due is not credited automatically for the difference: TokenBlox checks it by hand. If less than the price reaches TokenBlox after the payment provider\'s and network fees, the payment is reviewed before any Tokens are added; if it is not accepted, what arrived is returned to you by hand. Contact Support (Payment / Withdrawal) with your order ID.')],
      ['Fees and taxes', P('Any payment fee and any tax that applies in your country are shown separately before you pay. If a fee is not shown, TokenBlox pays it. Taxes we collect are passed on to the tax authority.'), 'VAT and sales-tax rules per country'],
      ['Tokens from TokenBlox', P('Tokens TokenBlox gives you (tournament and giveaway prizes paid in Tokens, grants, extra Tokens included with a purchase, staff-made gift cards) are backed like bought Tokens. Tokens you receive as a tip arrive exactly as the sender had them.')],
      ['Bonus Tokens', P('Some giveaways and tournaments pay Bonus Tokens. They are a separate promotional balance with no money set aside for them. They cannot be withdrawn, cashed out, transferred or used for cash-prize matches or gift cards, and they can only be spent on what TokenBlox allows, while it allows it.')],
      ['Legacy Tokens', P('Tokens that existed before this system are not backed by money. They stay in your wallet as "Legacy" Tokens and keep their history. They can be used for cosmetics, VIP and Token matches against other legacy Tokens while TokenBlox allows it, but never for cash-prize matches, withdrawals or anything that turns them into money.')],
      ['What you buy with Tokens', P('When you spend Tokens on an item or service sold by TokenBlox (shop items, VIP, tools), you receive it at once (VIP runs for the period shown). If an item cannot be delivered you are not charged. Refunds follow the law and the refund rules below.')],
      ['Gift cards', P('A gift card holds the Tokens that were paid for, can be redeemed once and may expire if the card says so (where the law allows). Codes are like cash: keep them private. Lost or shared codes cannot be replaced. Extra value TokenBlox adds to a card counts like the rest of its value. Unredeemed value stays yours until it is redeemed, refunded or lawfully expires.'), 'expiry and consumer rules'],
      ['Gift card store', P('You can spend Available (backed) Tokens on third-party gift cards in the Gift card store, including cryptocurrency gift cards such as Binance (BTC or USDT), Crypto Voucher and Bitrefill. This is a purchase: the card\'s price in Tokens is taken from your balance and you receive its code. It is not a withdrawal, and TokenBlox never sends you cryptocurrency for Tokens. Pending Tokens, legacy Tokens and promotional Tokens cannot buy gift cards. The card\'s issuer, not TokenBlox, decides how and where the card can be redeemed, what it is worth when redeemed, and any fees, limits or checks (including identity checks) it applies. Each card shows where it works, and cards are sold only while they are in stock. Codes are like cash: keep them private.'), 'cryptocurrency gift cards bought with Tokens (owner decision, October 2026): virtual-asset and AML rules, issuers\' resale terms'],
      ['Refunds', P('Purchases are final: TokenBlox does not give refunds because you changed your mind. This does not take away any right you have under the consumer law where you live. TokenBlox fixes problems on its side:') + '<ul>' + [
        '<b>Paid but no Tokens, or paid twice:</b> after checking the payment, TokenBlox adds the missing Tokens or returns the extra payment.',
        '<b>An item or gift card that was not delivered:</b> you are not charged, or the Tokens are returned (automatically, or after the owner checks a supplier order whose result is unclear).',
        '<b>A gift card code that does not work:</b> tell Support before you share it or try it anywhere else. TokenBlox checks it with the supplier and refunds the Tokens if the code was faulty.',
        '<b>Payment errors and technical mistakes:</b> corrected with a visible correction entry (see "Mistakes").'
      ].map((x) => '<li>' + x + '</li>').join('') + '</ul>' + P('Ask through a Support ticket in the "Payment / Withdrawal" category with your order ID; most of these are handled by hand. A cryptocurrency payment is refunded by hand by TokenBlox, for the whole order, after a check, and network fees may apply. If some of that order\'s Tokens were already spent, the Tokens left are taken back, the spent part is recorded as owed and the account is put on a payment hold until it is settled. Cash-match entries and withdrawals are not purchases: they follow the Cash-prize match and Withdrawal terms. If TokenBlox closes for good, the closure rules in the Terms of Service apply instead of this section.'), 'Israel Consumer Protection Law, EU withdrawal right for digital content'],
      ['Chargebacks and fraud', P('If a payment is reversed, charged back or found to be fraudulent, we remove the Tokens from that payment, may put the account on hold and may recover amounts that were already used. We never change your balance silently: every change appears in your transaction history.')],
      ['Countries', P('Buying Tokens and gift cards is only available in countries where TokenBlox allows it and only from your country of residence. Rules are set per country, not per state or province, so you must also follow the law where you live. Blocking a country never removes balances you already have.')],
      ['Mistakes', P('If a technical error credits or removes Tokens wrongly, we correct it with a visible, linked correction entry.'), 'review']
    ]
  },
  cash: {
    version: '2026-10-16',
    title: 'Cash-prize matches',
    sections: [
      ['Eligibility', P('You must be 18 or older (or the age of majority where you live, if that is higher) and live in a country where cash-prize matches are allowed. Rules are set per country, not per state or province, so you must also follow the law where you live. One account per person.'), 'skill-game rules per country; KYC is not routine (owner decision, October 2026)'],
      ['Entry and prize pool', P('Your entry is locked when you create or join the match (a 2v2 teammate\'s entry locks when they press Ready, unless their captain pays it). The prize pool is exactly the entries of all players. The platform fee (shown before you join, currently 10%) is fixed when the match is created; it is taken from the pool, and the rest goes to the winner. TokenBlox never adds a prize it has not been paid for.')],
      ['What can be staked', P('Real Money winnings and Available (backed) Tokens (bought, won in funded tournaments or granted by TokenBlox) can be used as a cash entry; you choose which. Pending Tokens and legacy Tokens cannot. The winner receives the pool minus the platform fee as Real Money, held for at least 3 days first, and longer while an appeal or review is open.')],
      ['Results and disputes', P('Results follow the match rules, the result confirmation and the dispute process. The <a href="/rules">Rules</a> say what happens when a player disconnects, does not join, misses the Ready check, does not answer a result, or when both sides claim the win.') + P('<b>Appeals.</b> Each player in the match can appeal a staff decision on it once, from the match page, within 48 hours of the time the decision was made (tournament matches: through Support). A staff member other than the one who decided reviews it, and the evidence, reasons, times and staff involved are recorded. While an appeal is open, the cash winnings from that match stay on hold. If the decision is overturned, only the owner applies the change, while the winnings are still on hold; if it can no longer be applied (for example the winnings were already released or the entries refunded), the appeal is closed with a reason. Nothing is changed silently, and a result changed after an appeal is final. If no staff member can review a decision independently, it cannot be appealed on the site: contact Support. A decision that is not appealed in time stays as it is.'), 'review'],
      ['Fair play', P('Losing on purpose, playing against your own accounts, sharing accounts, arranging results or moving value between accounts is forbidden. Unusual matches may be held for review; winnings under review stay on hold and cannot be withdrawn until the review ends. Real Money already released is not taken back automatically. We do not treat a shared internet connection alone as proof.')],
      ['Cancellations', P('If a match is cancelled or staff declare it a no-contest, every player gets back exactly what they put in, in the same form, and no fee is taken.')]
    ]
  },
  withdrawals: {
    version: '2026-10-16.2',
    title: 'Withdrawals',
    sections: [
      ['What can be withdrawn', P('Only Real Money that passed every check: cash-prize winnings, and Real Money TokenBlox awards you (for example a Real-Money giveaway prize). Purchased and promotional Tokens can never be withdrawn. Spending Tokens in the Gift card store, including on cryptocurrency gift cards, is a purchase under the Payments terms, not a withdrawal.'), 'KYC is not routine; only where a law, a payment provider or a specific compliance requirement needs it (owner decision, October 2026): KYC/AML, Israel Prohibition on Money Laundering Law'],
      ['Limits', P('Each withdrawal is between the minimum and maximum shown on the wallet page (currently $20 and $100). Daily, weekly and monthly limits apply, and withdrawals pause for a short time (currently 10 minutes) after you change your payout address.')],
      ['Processing', P('The amount is reserved as soon as you ask. Withdrawals are reviewed under these terms and sent by TokenBlox, manually or automatically once approved, and paid in the coin you chose: USDT (ERC-20 on the Ethereum network) or Bitcoin. The network fee for sending it is paid by TokenBlox. You can follow each request\'s status on the Wallet page; no payout time is guaranteed. A withdrawal is complete only when its transaction is confirmed on the blockchain. If a payout fails or is not sent, the money returns to your available balance once TokenBlox has confirmed that nothing was sent. Fees, if any, are shown before you confirm. Blockchain transactions cannot be reversed, so check your payout address.')],
      ['Holds', P('We may hold a withdrawal while we review unusual activity, a payment dispute or a chargeback, or while we ask for information that a law, a payment provider or a specific compliance requirement makes necessary. Withdrawals do not normally need identity documents; we ask for them only in those cases. If such information is required and cannot be provided or checked, the withdrawal is not approved: it stays on hold, or it is cancelled and the money returns to your balance. We tell you why and do not take legitimate winnings away.')],
      ['Banned and suspended accounts', P('If your account is banned, you cannot request withdrawals yourself. Real Money that is legitimately yours stays recorded and is not taken away because of the ban alone; winnings under review stay on hold. The owner reviews your balance separately and can pay it to the payout address saved on your account, through the normal payout steps and limits. This does not lift the ban. Contact TokenBlox support in Discord, or email the address in the Terms of Service, about it. If your account is suspended, you can withdraw again once the suspension ends or is lifted.')],
      ['Taxes', P('You are responsible for any taxes on your winnings. We may have to report payouts to tax authorities.'), 'tax reporting']
    ]
  }
};
function hashOf(doc) { const d = DOCS[doc]; return crypto.createHash('sha256').update(doc + '|' + d.version + '|' + JSON.stringify(d.sections.map(([t, h]) => [t, h]))).digest('hex').slice(0, 16); }
function list(db) {
  db.finance = db.finance && typeof db.finance === 'object' ? db.finance : {};
  if (!Array.isArray(db.finance.termsAcceptances)) db.finance.termsAcceptances = [];
  return db.finance.termsAcceptances;
}
function accepted(db, user, doc) { const d = DOCS[doc]; return Boolean(d && user) && list(db).some((a) => a.userId === user.id && a.doc === doc && a.version === d.version && a.hash === hashOf(doc)); }
function accept(db, user, doc, req = null) {
  const d = DOCS[doc];
  if (!d) throw new Error('Unknown terms document: ' + doc);
  if (accepted(db, user, doc)) return d.version;
  let ip = null;
  try { const security = require('./security'); const raw = req ? security.clientIp(req) : null; ip = raw && !security.isPrivateAddress(raw) ? raw : null; } catch {}
  list(db).push({ id: id('tac'), userId: user.id, doc, version: d.version, hash: hashOf(doc), ip, at: now() });
  return d.version;
}
function lawyerItems() {
  const out = [];
  for (const [doc, d] of Object.entries(DOCS)) for (const [title, , note] of d.sections) if (note) out.push(d.title + ' → ' + title + (note === 'review' ? '' : ' (' + note + ')'));
  return out;
}
module.exports = { DOCS, accepted, accept, hashOf, lawyerItems };
