// Versioned money terms (docs/financial/FINANCIAL_SYSTEM.md section 10, phase F7). The player
// accepts the relevant document before a money action: payments (buying Tokens and gift cards),
// cash (cash-prize matches) and withdrawals. Each acceptance is kept: who, which document,
// which version and its content hash, when, and the public address it came from.
//
// THESE TEXTS ARE DRAFTS. Every section marked [LAWYER] must be reviewed by a qualified lawyer
// before real money is switched on (the launch checklist requires a recorded legal approval).
const crypto = require('crypto');
const { id, now } = require('./store');

const P = (t) => '<p>' + t + '</p>';
const DOCS = {
  payments: {
    version: '2026-10-draft-2',
    title: 'Payments, Tokens and gift cards',
    sections: [
      ['Draft', P('This is a draft. It is not in force and real-money features are switched off until it has been reviewed by a lawyer and published.')],
      ['What Tokens are', P('Tokens are a virtual currency for use on TokenBlox only. Tokens are <b>not money</b>, are not a deposit, earn no interest and <b>cannot be withdrawn, sold or exchanged for money</b>, whether you bought them or received them for free. [LAWYER]')],
      ['Buying Tokens', P('Prices, the number of Tokens and any fees are shown before you pay. You pay through a payment provider on its own page; we never see your full card details. Your Tokens are added only after the provider confirms the payment. They show as "Purchased (clearing)" until the payment clears (normally up to 7 days) and then as "Purchased".')],
      ['Promotional Tokens', P('Tokens you receive for free (starting balance, events, giveaways, prizes from free tournaments, tips, compensation, bonuses) are promotional. They can be used on TokenBlox but never as a stake in cash-prize matches and never withdrawn.')],
      ['Gift cards', P('A gift card holds the Tokens that were paid for, can be redeemed once and may expire if the card says so (where the law allows). Codes are like cash: keep them private. Lost or shared codes cannot be replaced. Extra value added by TokenBlox is promotional. [LAWYER: expiry and consumer rules]')],
      ['Refunds', P('Purchased Tokens that you have not used can be refunded where the law requires it, for example under consumer protection rules for digital content. Tokens already spent are generally not refundable. [LAWYER: Israel Consumer Protection Law, EU withdrawal right for digital content]')],
      ['Chargebacks and fraud', P('If a payment is reversed, charged back or found to be fraudulent, we remove the Tokens from that payment, may put the account on hold and may recover amounts that were already used. We never change your balance silently: every change appears in your transaction history.')],
      ['Countries', P('Buying Tokens and gift cards is only available in countries where TokenBlox allows it and only from your country of residence. Blocking a country never removes balances you already have.')],
      ['Mistakes', P('If a technical error credits or removes Tokens wrongly, we correct it with a visible, linked correction entry. [LAWYER]')]
    ]
  },
  cash: {
    version: '2026-10-draft-2',
    title: 'Cash-prize matches',
    sections: [
      ['Draft', P('This is a draft. Cash-prize matches are not available until legal review, provider approval and the owner switch them on.')],
      ['Eligibility', P('You must be 18 or older (or the age of majority where you live), live in a country where cash-prize matches are allowed, and pass identity checks before withdrawing. One account per person. [LAWYER: skill-game rules per country]')],
      ['Entry and prize pool', P('Your entry is locked when you join and the prize pool is exactly the entries of all players. The platform fee (shown before you join, currently 10%) is taken from the pool, and the rest goes to the winner. TokenBlox never adds a prize it has not been paid for.')],
      ['What can be staked', P('Only Real Money winnings and purchased, cleared Tokens can be used as a cash entry. Promotional Tokens cannot.')],
      ['Results and disputes', P('Results follow the match rules, the result confirmation and the dispute process. Staff decisions can be appealed through support. [LAWYER]')],
      ['Fair play', P('Losing on purpose, playing against your own accounts, sharing accounts, arranging results or moving value between accounts is forbidden. Unusual matches may be held for review; winnings under review cannot be withdrawn until the review ends. We do not treat a shared internet connection alone as proof.')],
      ['Cancellations', P('If a match is cancelled, every player gets back exactly what they put in, in the same form.')]
    ]
  },
  withdrawals: {
    version: '2026-10-draft-2',
    title: 'Withdrawals',
    sections: [
      ['Draft', P('This is a draft. Withdrawals are not available until legal review, provider approval and the owner switch them on.')],
      ['What can be withdrawn', P('Only Real Money from cash-prize winnings that passed every check. Tokens can never be withdrawn.')],
      ['Limits', P('Each withdrawal is between the minimum and maximum shown on the wallet page (currently $20 and $100). Daily, weekly and monthly limits and waiting periods for new accounts and new payout methods apply.')],
      ['Identity, age and sanctions', P('Before your first withdrawal we verify your identity and age and check sanctions lists, through a specialised provider. [LAWYER: KYC/AML, Israel Prohibition on Money Laundering Law, privacy]')],
      ['Processing', P('The amount is reserved as soon as you ask. A withdrawal is complete only when the payout provider confirms it. If a payout fails, the money returns to your available balance. Fees, if any, are shown before you confirm.')],
      ['Holds', P('We may hold a withdrawal while we review unusual activity, a payment dispute or a chargeback. We tell you why and do not take legitimate winnings away.')],
      ['Taxes', P('You are responsible for any taxes on your winnings. We may have to report payouts to tax authorities. [LAWYER: tax reporting]')]
    ]
  }
};
function hashOf(doc) { const d = DOCS[doc]; return crypto.createHash('sha256').update(doc + '|' + d.version + '|' + JSON.stringify(d.sections)).digest('hex').slice(0, 16); }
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
  for (const [doc, d] of Object.entries(DOCS)) for (const [title, html] of d.sections) if (html.includes('[LAWYER')) out.push(d.title + ' → ' + title);
  return out;
}
module.exports = { DOCS, accepted, accept, hashOf, lawyerItems };
