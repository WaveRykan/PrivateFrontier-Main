# Plisio crypto payments (BTC, USDT ERC-20)

Plisio is wired into Buy Tokens under **Crypto**, next to the existing Card option. It is an
**owner-only live test**: nobody else can see or use it, and it stays off until the owner
switches it on with an environment variable. Code: `lib/plisio.js`. Test: `npm run test:plisio`.

Built from Plisio's documentation (plisio.net/documentation, read October 2026):
*Create an invoice*, *Manage invoice updates and cash-in*, *Transaction details* and
*Supported cryptocurrencies*. The coin IDs are `BTC` and `USDT` (USDT is Plisio's "Tether
ERC-20" on Ethereum; the TRC-20, BEP-20, TON and Solana versions have other IDs and are not
offered).

## How a payment is handled

1. The owner picks a package, accepts the terms and chooses **Crypto → Bitcoin** or
   **Crypto → Tether (USDT, ERC-20)**. The server checks that the account is the owner's and
   that `PLISIO_OWNER_TEST` is on; anyone else is refused on the server, whatever the page shows.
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
   as clearing at Plisio (`provider:plisio:clearing`); it is never counted as settled cash.
   The Tokens are usable at once when TokenBlox's own available business funds cover them
   (the existing "instant" rule). Otherwise they are added as **clearing** Tokens, which cannot
   be spent. Unlike Xsolla and PayDo, Plisio has **no settlement step yet**, so such Tokens stay
   clearing until one is decided (see *Open decision* below).

| What happens | Result |
|---|---|
| Waiting / partly paid / confirming (`new`, `pending`, `pending internal`) | Nothing yet; the order page shows Plisio's status, amounts and confirmations |
| Paid in full | Tokens added once |
| Overpaid (`mismatch`) | Tokens for the order added; the owner is told to return the difference in Plisio |
| Underpaid, even if Plisio's tolerance marks it `completed` | No Tokens; flagged for the owner |
| Expired with part of the money | Order failed, no Tokens; the owner is told to return it in Plisio |
| Expired / cancelled / error with no money | Order failed |
| Wrong total, coin or currency; another invoice id | No Tokens; flagged for the owner |
| Callbacks arriving out of order (a late "pending" after "completed") | Credited from the paid notice |
| Plisio says paid but its signed notice never arrives | Not credited; the owner is told after 30 minutes |
| Money arrives after the order already expired | Not credited, not shown as paid; the owner is told to return it |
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
| `PLISIO_OWNER_TEST` | `1` | only when you authorise the live test; delete it to switch Plisio off |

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

## Open decision: when does Plisio money count as settled?

Crypto payments cannot be charged back, but the money sits in your Plisio balance, not in a
bank account TokenBlox can check. Today nothing moves it from clearing to settled, so:
- your test purchase gives usable Tokens only if TokenBlox already has enough available business
  funds (Admin → Finance shows them); otherwise the Tokens stay "clearing" and cannot be spent;
- Plisio money is not counted as business money.

Options: (a) treat a Plisio payment as settled once Plisio reports it `completed` (crypto is
final); (b) settle only when you move the money out of Plisio and confirm it, like Xsolla's
payout check. Nothing is built for either until you choose.
