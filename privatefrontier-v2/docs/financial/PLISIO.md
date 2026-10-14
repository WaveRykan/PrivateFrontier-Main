# Plisio crypto payments (BTC, USDT ERC-20)

Plisio is wired into Buy Tokens under **Crypto**, next to the existing Card option. It has two
modes, both off until the owner sets an environment variable:

- **Public launch** (`PLISIO_PUBLIC=1`, owner decision October 2026): every player can buy Tokens
  with Plisio, but only while Token sales are switched on in Admin → Finance (owner, two-step
  code, every Token sales condition met) and their country allows it. See "Public launch" below.
- **Owner live test** (`PLISIO_OWNER_TEST=1`): the owner alone can pay with Plisio while Token
  sales are closed to players. Not needed for the public launch; it changes nothing for players.

Withdrawals are a separate step: they are paid by the owner, by hand, in USDT (ERC-20) from the
payout wallet, and a payout counts as paid only after its Ethereum transaction is checked (see
"Manual USDT payouts").

Code: `lib/plisio.js`. Tests: `npm run test:plisio` (owner test and every payment outcome) and
`npm run test:plisio-launch` (public launch: gates, purchases, cash matches, manual payouts).

Built from Plisio's documentation (plisio.net/documentation, read October 2026):
*Create an invoice*, *Manage invoice updates and cash-in*, *Transaction details* and
*Supported cryptocurrencies*. The coin IDs are `BTC` and `USDT` (USDT is Plisio's "Tether
ERC-20" on Ethereum; the TRC-20, BEP-20, TON and Solana versions have other IDs and are not
offered).

## How a payment is handled

1. The buyer picks a package, accepts the terms and chooses **Crypto → Bitcoin** or
   **Crypto → Tether (USDT, ERC-20)**. The server decides who may pay with Plisio
   (`plisio.allowedFor`), whatever the page shows:
   - public launch (`PLISIO_PUBLIC=1`): any player, but only while Token sales are on and the
     player's country allows buying;
   - owner live test (`PLISIO_OWNER_TEST=1`): the owner only, also while Token sales are closed;
   - business deposits (`capital`): the owner only, in either mode.
   Everyone else is refused and nothing is charged.
2. `GET /wallet/orders/<order>/pay` asks Plisio for an invoice (`GET /invoices/new`) for the
   order's exact USD total, payable only in the chosen coin, numbered with the order id, and
   sends the browser to Plisio's payment page. A second visit reuses the same invoice until it
   expires.
3. Plisio calls `POST /api/payments/webhook/plisio?json=true`. The callback's `verify_hash`
   (HMAC-SHA1 with the secret key, Plisio's Node method) must match; it is recorded, never
   credited from.
4. The payout job (every minute) asks Plisio's API for the invoice (`GET /operations/<id>`)
   and credits the order **once** only when Plisio says `completed` (or `mismatch` =
   overpaid) **and** a verified callback for that same invoice shows this order, USD, the order's
   exact total, the chosen coin, and a received amount at least the invoice total.
5. Tokens are added through the existing payment path (`payments.applyVerified`, event
   `plisio:<invoice>:paid`), so duplicates and replays never credit twice. The money is booked
   as clearing at Plisio (`provider:plisio:clearing`); it counts as settled cash only after the settlement step below.
   The Tokens are usable at once when TokenBlox's own available business funds cover them
   (the existing "instant" rule). Otherwise they are added as **clearing** Tokens, which cannot
   be spent until the payment settles (see *Settlement* below).

| What happens | Result |
|---|---|
| Waiting / partly paid / confirming (`new`, `pending`, `pending internal`) | Nothing yet; the order page shows Plisio's status, amounts and confirmations |
| Paid in full | Tokens added once |
| Overpaid (`mismatch`) | Tokens for the order added; the extra is recorded as owed back to the payer (see *Owed back to payers*) |
| Underpaid, even if Plisio's tolerance marks it `completed` | No Tokens; the amount is recorded as owed back to the payer and flagged |
| Expired with part of the money | Order failed, no Tokens; the amount is recorded as owed back to the payer |
| Expired / cancelled / error with no money | Order failed |
| Wrong total, coin or currency; another invoice id | No Tokens; flagged for the owner (money sent to another invoice of the order is recorded as owed back) |
| Callbacks arriving out of order (a late "pending" after "completed") | Credited from the paid notice |
| Plisio says paid but its signed notice never arrives | Not credited; the owner is told after 30 minutes |
| Money arrives after the order already expired (or a second payment on a credited order) | Not credited, not shown as paid; recorded as owed back to the payer and flagged once |
| Plisio called the invoice expired, then paid, before the job ran | Not credited automatically (the coin amount was set at the old rate); flagged for the owner |
| One order's answer cannot be applied (an error) | Only that order is skipped and flagged; the other orders are still credited |
| Invoice still open after 3 days | The owner is told once; it is no longer checked |
| Forged or changed callback | Refused (422) and logged as a security event |
| Coming back to the website ("To the site") | Shows the order; credits nothing |

Never called: Plisio withdrawals, mass withdrawals, exchanges, deposits. Refunds are done by
hand in Plisio. Cash-prize matches and withdrawals are unchanged (still closed).

## Plisio's fee

Plisio's own fee table says, for Tether (USDT) ERC-20: "minimum $0.5 up to 0.5%". So on small
USDT invoices the fee is the **$0.50 minimum**, not 0.5% (0.5% of $3 would be only $0.015). On
the owner's $3 invoice that is the 0.50 USDT seen: 3.00 USDT for the order plus 0.50 USDT, added
to the buyer's total because the shop is set to "client pays" (Plisio → API settings →
*Commission paid by*). With "shop pays", the buyer pays 3.00 and Plisio keeps 0.50 of it.

TokenBlox never assumes a fee. It reads Plisio's figures from the signed paid notice
(`invoice_commission`, `invoice_sum`, `invoice_total_sum`, `source_rate`) and works out who paid
(`plisio.reconcileFee`):

| Case | Plisio's figures | TokenBlox books |
|---|---|---|
| Buyer pays (client) | `invoice_sum` = the order's value in the coin, `invoice_total_sum` = sum + commission | nothing: the full order total is due from Plisio; the order page shows the buyer's fee |
| TokenBlox pays (shop) | `invoice_total_sum` = the order's value, `invoice_sum` = total − commission | `expense:provider_fees` + fee, `provider:plisio:clearing` − fee (journal `payment_fee`, once per order) |
| No commission | commission 0 | nothing |
| Missing or inconsistent figures | — | no fee; flagged to the owner (`plisio_fee_unknown`) |

The fee in dollars is the order total × commission ÷ the coin amount it was taken from, so the
coin's exchange rate does not matter (works for BTC too). Plisio's `source_rate` is rounded, so
a sum only counts as matching within the rate's precision; when the commission is too small to
tell the two cases apart at that precision (e.g. a tiny percentage on a large BTC order), the fee
is "unknown" and flagged rather than guessed. Percentage and minimum fees need no
special handling: the commission is what Plisio reports. The player always gets exactly the
package's Tokens with full $1 backing; a fee only lowers TokenBlox's margin (`order.margin`,
which raises the usual negative-margin alert). If a settlement step is added later, it moves only
what is left in clearing and does not book the fee again (`order.feeBookedCents`).

## Railway environment variables

| Variable | Value | When |
|---|---|---|
| `PLISIO_SECRET_KEY` | the **Secret key** from Plisio → API → API settings (your shop) | now (Plisio stays off without the next one) |
| `PUBLIC_URL` | `https://tokenblox.site` | if not already set |
| `PLISIO_PUBLIC` | `1` | only when you approve the public launch: Plisio becomes a live provider for players (Token sales must still be switched on in Admin → Finance) |
| `PLISIO_OWNER_TEST` | `1` | optional: the owner may pay with Plisio while Token sales are closed |
| `PAYOUTS_MANUAL_USDT` | `1` | when you are ready to pay withdrawals by hand in USDT (ERC-20); without it, real money (cash matches and withdrawals) cannot be switched on |
| `ETH_RPC_URL` | an Ethereum **mainnet** JSON-RPC address (https; for example from Infura or Alchemy) | **required** for manual payouts: each payout is marked paid only after its transaction is checked on Ethereum. It may contain an API key; it is never logged or shown |
| `PAYOUT_FROM_ADDRESS` | your payout wallet's Ethereum address | **required** for manual payouts: payouts must come from this wallet |
| `ETH_MIN_CONFIRMATIONS` | number, default and minimum `12` | optional: ask for more confirmations (a lower value is ignored) |
| `ETH_RPC_URL_2` | a second Ethereum mainnet JSON-RPC address from **another provider** (https) | recommended: every check must then be seen identically by both nodes. Once set it must work: an invalid value (or the same node as `ETH_RPC_URL`) switches manual payouts off, and a second node that does not answer holds everything until it does |

Optional: `PLISIO_EXPIRE_MIN` (invoice lifetime in minutes, default 60), `PLISIO_CALLBACK_IPS`
(comma list of addresses allowed to send callbacks; Plisio does not publish its addresses, so
leave it empty), `PLISIO_API_BASE` (default `https://api.plisio.net/api/v1`; in production only an
`https://api.plisio.net/` address is accepted, since the key travels in the request). The secret key is
never sent to the browser, never stored in the database and is removed from any logged error.

## Plisio dashboard (your Custom API website)

| Field | Enter |
|---|---|
| Status URL | `https://tokenblox.site/api/payments/webhook/plisio?json=true` |
| Success URL | `https://tokenblox.site/wallet` |
| Failed URL | `https://tokenblox.site/wallet` |
| Supported currencies | BTC and USDT (Tether ERC-20) |
| Underpayment allowed % | 0 (TokenBlox refuses short payments anyway) |
| Expiration period | 60 minutes (or match `PLISIO_EXPIRE_MIN`) |
| White-label | off |
| Disable withdrawal via API | on |
| Limit Access by IP address | leave empty, unless Railway gives you a fixed outgoing address |

Each invoice also sends its own callback URL and return links (the order page), so these
dashboard values are a fallback.

## The owner's live test (only after you authorise it)

This is the owner-only mode (`PLISIO_OWNER_TEST`). It is not part of the public launch and is
not needed for it; for players, see "Public launch" below.

1. In Plisio, check the dashboard values above and that the shop is approved for payments.
2. In TokenBlox: Settings → set your country of residence; Admin → Countries → allow "Buy
   Tokens" for that country (country rules are unchanged and apply to this test too).
3. In Railway, set `PLISIO_SECRET_KEY`, check `PUBLIC_URL`, then set `PLISIO_OWNER_TEST=1`.
   Railway restarts the website.
4. On tokenblox.site, signed in as the owner: Wallet → Buy Tokens → pick the smallest package
   → accept the terms → Continue → **Crypto → Bitcoin** or **Tether (USDT, ERC-20)**.
5. On Plisio's page, send exactly the amount shown, on the network shown (Bitcoin, or
   Ethereum for USDT).
6. Back on TokenBlox, the order page shows the status. Tokens arrive within about a minute of
   Plisio confirming the payment. Check Wallet and Admin → Finance.
7. Delete `PLISIO_OWNER_TEST` in Railway to close Plisio again.

Before step 4, check (each one otherwise blocks the test, safely, with nothing charged):
- **Country:** Buy Tokens needs your residence set, the country allowed for "Buy Tokens", and a
  verified Cloudflare edge (`TRUST_PROXY=cloudflare`, matching `CF_EDGE_SECRET`) whose
  `CF-IPCountry` is the same country.
- **Production mode:** `NODE_ENV=production` on Railway, so the Plisio API address and callback
  URLs are locked to Plisio's own https host.
- **Settlement limit:** Admin → Finance → Holds and reserves → "Plisio: most settled money left at
  Plisio". At $0 the payment is credited but never settles, so its Tokens stay clearing unless
  business funds already cover them.
- **Signature check:** if Plisio's callbacks are refused ("verify_hash does not match" security
  events), nothing is credited and you are told after 30 minutes. Check the secret key.
- **Refunds:** a refund recorded in Admin → Finance puts a payment hold on the buyer's account; a
  refund hold ends on its own once nothing is owed (owner decision, PR #91).

## Settlement (owner decision, October 2026: option A with safeguards)

A confirmed Plisio payment counts as **settled** (`provider:plisio:settled`, business money that
counts toward reserves; its clearing Tokens become usable) once Plisio has confirmed it, **but only
while the settled money still sitting at Plisio stays within your limit**:

- **The limit:** Admin → Finance → Holds and reserves → "Plisio: most settled money left at
  Plisio" (`plisioHeldCapCents`, owner + two-step code like every finance setting). It starts at
  **$0, which means no Plisio payment settles** until you set it.
- **What sits at Plisio** comes only from Plisio's API, never from typed figures: for each coin,
  your balance (`GET /balances/<coin>`) less the coin that waiting confirmed payments left there
  (Plisio's `invoice_sum` from their signed notices), valued at Plisio's current USD price
  (`GET /currencies/USD`: `price_usd`, else 1 ÷ `rate_usd`), rounded up. So a falling BTC price
  never lets settled money at Plisio pass the limit. Checked at most every 2 minutes, only while
  payments are waiting, and never by two runs at once.
- **Order:** waiting payments settle oldest first. One that would push the money counted at
  Plisio over the limit waits, and so does every newer one.
- **Withdrawals:** withdraw to your own wallet in Plisio's dashboard (TokenBlox never calls
  Plisio's withdrawal API), **at most the "Settled money counted at Plisio"** shown in Admin →
  Finance. Your Plisio balance drops, so waiting payments settle on the next check. Withdrawn
  money stays in the books as settled Plisio money.
- **The balance must still hold a payment for it to settle:** for each coin, Plisio's balance must
  cover the coin of every payment still waiting. If it does not, money left Plisio before it
  settled (a refund made by hand, or a withdrawal of unsettled money), so nothing settles and you
  are told. Record the refund (below), or, if you withdrew it, press "I withdrew it: settle"
  (owner + two-step code, reason, audited).
- **Owed back to payers:** crypto Plisio received but did not turn into Tokens (overpaid, underpaid,
  late, a second payment, another invoice) is recorded on the order as owed back to the payer and is
  not counted as part of Plisio's balance in this check, so it cannot hide a refund that was not
  recorded. It is never credited automatically. Return it by hand from Plisio's balance to an address
  the payer gives Support, then record it under Admin → Finance → Plisio settlement → Owed back to
  payers ("Record returned": owner + two-step code, transaction id, reason; audited, once). The
  emergency pause and the wind-down never block this. The payer sees the amount and its status on
  the order page.
- **Fee must be known:** a payment whose Plisio fee could not be worked out keeps its Tokens
  (clearing) but never settles until you record the fee you see in Plisio ("Record fee": TokenBlox's
  part in dollars, 0 if the buyer paid it; owner + two-step code, reason, audited; booked once).
- **Plisio unreachable** or a rate/balance missing: nothing settles (fail closed); Admin →
  Finance → Plisio settlement says why.
- **A payment you refunded by hand in Plisio:** press "Record refund made in Plisio" on it in
  Admin → Finance → Plisio settlement (owner + two-step code, reason, audited; works before or
  after it settled). It goes through the site's normal refund path (`reverseOrder`, the same as
  every provider) for the order's full total: the Tokens are taken back once, Tokens already spent
  become a debt, and the buyer's account gets a payment hold. The money at Plisio (clearing or
  settled) goes down by the total; a fee TokenBlox paid stays its cost. Recorded once; a refunded
  payment never settles.
  **Which Tokens and when the hold ends depend on the site's refund rule, not on Plisio:** on
  `main` today a refund takes clearing Tokens first and its payment hold can only end when a
  dispute is won (there is no lift button yet). The agreed hybrid rule (own Tokens first, then
  only final Tokens, never another purchase's clearing Tokens) and automatic / manual hold
  lifting arrive with PR #88; Plisio refunds follow them with no change here.
- **Refused settlement:** set aside (the ones behind it still settle) until you press "Allow
  settling".
- **Fees:** a fee TokenBlox paid was already booked when the payment was credited; settlement
  moves only the rest (`order.feeBookedCents`).

Effects: players' Tokens from a settled payment become usable (after `clearingDays`, 0 by default);
business funds and reserves include settled Plisio money; refunds remain manual in Plisio;
reporting shows the payment as settled revenue. Risks you accept with this option: Plisio holds
the money until you withdraw (the limit caps how much), and BTC can lose value before you
withdraw (USDT is stable; the check uses Plisio's current rate).

## Public launch (owner decision, October 2026)

Players buy Tokens with BTC or USDT (ERC-20); bought Tokens clear through settlement; cleared
Tokens enter 1v1 and 2v2 cash-prize matches; winnings go on hold and are then withdrawable; the
owner pays withdrawals by hand in USDT (ERC-20). Bought Tokens are never withdrawable: only Real
Money winnings are (1 Token = $1 stays fixed). Nothing here is switched on by deploying the code.

**What each switch does (all are needed, none bypasses a check):**

| Switch | Where | Opens |
|---|---|---|
| `PLISIO_PUBLIC=1` | Railway | Plisio counts as a live payment provider |
| Token sales | Admin → Finance → Token sales (owner + two-step code) | buying Tokens, only when every Token sales condition is ticked: live provider, 1 Token = $1, a country allows buying, Cloudflare edge (`TRUST_PROXY=cloudflare` + `CF_EDGE_SECRET`), PostgreSQL in sync, owner two-step codes, and the Plisio settlement limit above $0 |
| `PAYOUTS_MANUAL_USDT=1` | Railway | the manual USDT payout method (players can save an Ethereum address) |
| `ETH_RPC_URL` + `PAYOUT_FROM_ADDRESS` | Railway | proof of each payout on Ethereum, from your payout wallet. Without both, manual payouts stay off: nothing can be started, marked paid or refunded as "not sent" |
| Real money | Admin → Finance → launch conditions (owner + two-step code) | cash-prize matches and withdrawals, only when every launch condition is ticked: 1 Token = $1, reserves healthy, a live provider, a payout method, a country allows cash play, PostgreSQL in sync, owner two-step codes |
| Countries | Admin → Countries (owner + two-step code) | per country: Buy Tokens, cash matches, withdrawals (all blocked by default) |

**Order of steps (only after you approve):**

1. Check the Plisio dashboard values above (Status URL, BTC + USDT ERC-20, underpayment 0%,
   "Disable withdrawal via API" on, **commission paid by the client**).
2. Railway: `TRUST_PROXY=cloudflare`, `CF_EDGE_SECRET` (and the Cloudflare rule that sends it as
   `X-TokenBlox-Edge`), `NODE_ENV=production`, `PUBLIC_URL`, `PLISIO_SECRET_KEY`.
3. Owner: two-step codes on (Admin → Finance → Two-step codes).
4. Admin → Finance → Holds and reserves → "Plisio: most settled money left at Plisio": the most
   money you accept to leave at Plisio (withdraw to your own wallet regularly; settlement stops
   when the limit is reached, and resumes after you withdraw).
5. Admin → Countries: allow "Buy Tokens" (and later "Cash matches", "Withdrawals") for the
   countries you have cleared.
6. Railway: `PLISIO_PUBLIC=1`. Admin → Finance → Token sales → switch on. Players can now buy.
7. Pay business money in: Admin → Finance → Position → "Pay business money in" → choose USDT or
   BTC. It counts once Plisio confirms and it settles. Reserves must cover 120% of what is owed
   to players plus the chargeback reserve, and package markups (11-20%) do not cover that alone.
8. Railway: `PAYOUTS_MANUAL_USDT=1`, `ETH_RPC_URL` and `PAYOUT_FROM_ADDRESS` (all three are
   required), and preferably `ETH_RPC_URL_2` from a second provider. Admin → Finance → real money → switch on (every launch condition must be ticked).
   Then allow "Cash matches" and "Withdrawals" per country.

**How purchased Tokens become usable:** a confirmed Plisio payment credits the Tokens at once
as *clearing*. They are usable in cash matches when either business funds already cover them
(then they are usable immediately), or the payment settles (Plisio confirmed it, its fee is
known, Plisio's balance still holds it, and the money left at Plisio stays within your limit).
Underpaid, expired or mismatched payments never credit Tokens; overpayments credit only the
package and flag the difference for you to return in Plisio.

## Manual USDT payouts (owner decision, October 2026)

Withdrawals are paid by the owner, by hand, in USDT on Ethereum (ERC-20), from the payout wallet
(`PAYOUT_FROM_ADDRESS`). Nothing is sent automatically and Plisio's withdrawal API is never called.
**A transaction hash is not proof of payment** (it can belong to a failed transaction, another
token, another address or another amount), so a payout is marked paid only after the transaction
itself is checked on Ethereum. There is no checklist or manual way to mark one paid.

Manual payouts are on only with all three of `PAYOUTS_MANUAL_USDT=1`, `ETH_RPC_URL` (https,
Ethereum mainnet) and `PAYOUT_FROM_ADDRESS`. Without the last two the payout method does not count
for the launch checklist, and nothing can be started, marked paid or refunded.

- **The player's address:** Wallet → Real Money → payout address, typed twice. It must be an
  Ethereum address (0x + 40 hex); a mixed-case address must pass its EIP-55 checksum (a typo is
  refused). Withdrawals pause for 10 minutes after the address is changed (a first address can be
  used at once).
- **The request:** the existing withdrawal rules apply (minimum, limits, holds, risk review,
  payment holds, country rules, terms; no waiting time for new accounts). The money is reserved at once.
  The player sees the fee ($2 + 5%) and the USDT amount they receive before confirming.
- **Payouts to send** (Admin → Finance, owner + two-step code):
  1. **Start payout:** the withdrawal becomes "being sent"; the player can no longer cancel it.
     The address is the one the player saved; if they changed it since the request, it cannot be
     started (reject it instead: the money goes back to the player). **Only one manual payout can
     be open at a time**: the payout wallet's nonces must belong to one payout. A second one can
     start once the first is paid on Ethereum or refunded with a proven cancellation.
  2. **Wait for "Send now".** The row shows "preparing: do not send yet" until the payout check
     (every minute) has read the payout wallet's nonce from every configured node, all nodes agree
     and nothing is waiting to be mined, and has stored it with the withdrawal. Only then does the
     row show what to send: **exactly** the USDT amount (the payout after the fee) on **Ethereum
     (ERC-20)** to the address shown, **from the payout wallet, with the nonce shown**. Do not
     send anything before.
  3. **Record the transaction:** the transaction hash (0x + 64 hex, used once), the USDT amount
     sent (must equal the payout), the network fee you paid in dollars and, optionally, the
     transaction's nonce (your wallet shows it). Every recorded transaction is kept as a payout
     attempt with its nonce (read from Ethereum; a nonce you typed must match). The payout stays "being
     sent" while the payout job (every minute) reads the transaction from Ethereum
     (`lib/usdtCheck.js`). It is marked paid only when all of these hold:
     - the node is Ethereum mainnet;
     - the transaction succeeded;
     - Tether's USDT contract (`0xdAC17F958D2ee523a2206206994597C13D831ec7`) moved **exactly** the
       payout to the player's address;
     - every such transfer came from `PAYOUT_FROM_ADDRESS`;
     - it was mined after the withdrawal request;
     - it has at least 12 confirmations (`ETH_MIN_CONFIRMATIONS` can only ask for more).

     A transaction that is not found or not confirmed yet waits. One that breaks a rule is
     rejected: nothing is paid, you are alerted, and you record the right transaction or "Not
     sent". A node on another chain is a setup error and never verifies.

     The journal entry that moves the money out (payout:in_flight → provider:payouts:settled;
     TokenBlox's fee is revenue and the network fee is an expense) carries the transaction hash and
     `verified_onchain`. The player sees "paid" with an Etherscan link.
     If you speed up or cancel a transaction in your wallet, it gets a new hash with the same
     nonce. Once another transaction with that nonce is final (12 confirmations), the recorded one
     can never be mined: its claim is rejected as "replaced or dropped". Record the replacement if
     it paid the player. A transaction that is merely delayed (fee too low) keeps waiting for as
     long as its nonce is still free; it is never rejected for being slow.
  - **Not sent:** an Ethereum node can never prove that a transaction was *not* broadcast: it can
    sit in another node's mempool, be sent privately, or be mined hours later. So "not found" is
    never a reason to refund, however long it lasts. What the chain does prove is nonce use: once a
    transaction from the payout wallet with nonce *n* is final, no other transaction from that wallet
    with nonce *n* or lower can ever be mined. The refund is therefore tied to a **cancellation**:
    1. Press **Not sent** with the reason. The money stays held ("held: no proven cancellation").
    2. After the next payout check, the row shows the nonce the cancellation needs: the highest of
       the nonce stored before sending, every recorded attempt's nonce, and every nonce the nodes
       saw waiting in the mempool at the first check.
    3. Send **0 ETH from the payout wallet to the payout wallet itself**, with no data, with that
       nonce (or higher), *after* pressing Not sent, and enter its hash in **Update "Not sent"**.
    4. The payout job refunds the player's available Real Money only when, on **every** configured
       node (`ETH_RPC_URL`, and `ETH_RPC_URL_2` when set):
       - the cancellation follows the procedure exactly: sent from the payout wallet **to the
         payout wallet**, **0 ETH**, **no data**, **succeeded**, mined after the "not sent"
         request, the required nonce or higher, and 12 confirmations;
       - the payout wallet has no transaction waiting to be mined;
       - since the withdrawal request, no USDT went to the player's address from the payout wallet,
         and no transfer of exactly the payout amount came from any wallet;
       - the node is Ethereum mainnet and in sync (newest block less than 3 minutes old);
       - the nodes agree on the cancellation's block;
       - the same proof holds on two checks at least 5 minutes apart, and 30 minutes have passed
         since the request.

    If USDT did go out (on any node), the refund is **stopped** (you are alerted with the
    transaction) and stays stopped even if a node later stops showing it: record that transaction
    instead. Pressing Not sent again starts the checks over, and the transfer stops it again. A cancellation from another wallet, mined before
    the request, sent to another address, moving ETH, carrying data, failed, with a nonce that is
    too low, or unknown to a node, proves nothing: the money stays held. While a recorded transaction is being checked, "Not sent" is refused. Recording a
    transaction withdraws a "not sent" request that was not refunded yet. A refund happens once.
  - **No release without proof.** If no cancellation can be proven (for example the wallet's key
    is lost), the money stays held. There is no button that returns it without proof: a payout
    signed earlier could still be mined, and the player would be paid twice.
  - **After a refund** the payout check keeps watching the player's address for 30 days. If USDT
    from the payout wallet still reaches it (a transaction that was not recorded, for example one
    signed with a higher nonce than the cancellation), every owner is alerted, it is audited, and
    the player gets a payment hold (no withdrawals) until you review it. Transactions recorded for
    any payout do not count.
  - **What a cancellation cannot cover.** It proves only that no transaction with its nonce *or
    lower* can be mined. A payout signed with a *higher* nonce (prepared in advance, or signed on
    another device that holds the key, and broadcast privately) could still be mined later; the
    30-day watch detects it but cannot prevent it. Keep it impossible in practice:
    - one payout wallet, used only for payouts, with its key on one hardware wallet;
    - send only after the row shows the nonce, one payout at a time, and never set nonces by hand
      except for a cancellation;
    - keep only the USDT needed for the payout being sent in the payout wallet (fund it just in
      time from another wallet): a transfer signed earlier then fails for lack of USDT.
- Every step is audited and raises a security event (started, claimed, claim replaced, claim
  rejected, prepared, verified, not sent requested, not sent updated, not sent stopped, not sent
  refunded, late transfer after a refund). Pay only from the
  payout wallet: sending straight from the Plisio balance lowers it (settlement then stops until you
  confirm the withdrawal in Plisio settlement), and a payout from another wallet is never verified.
