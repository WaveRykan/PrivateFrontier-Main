# NOWPayments: crypto payments (BTC, USDT ERC-20, SOL, USDC and USDT on Solana)

Owner decision, October 2026: NOWPayments replaced Plisio as TokenBlox's only cryptocurrency
payment provider. Code: `lib/nowpayments.js` (provider), `lib/paymentRoutes.js` (checkout and the
notification address), `lib/financehtml.js` / `lib/financeRoutes.js` (Admin → Finance →
NOWPayments). Built from NOWPayments' published API documentation (the "NOWPayments API" Postman
collection): Create invoice, Get payment status, Get the minimum payment amount, Instant Payment
Notifications, and Repeated / Wrong-Asset Deposits.

## 0. The five payment options

Each option is one coin on one network. The buyer cannot switch coin or network on NOWPayments'
page, and a payment in another coin or on another network is never credited.

| Option (id) | NOWPayments code | Network | Payout wallet variable | Settlement check |
|---|---|---|---|---|
| Bitcoin (`BTC`) | `btc` | Bitcoin | `NOWPAYMENTS_BTC_ADDRESS` | `BTC_API_URL` + `BTC_API_URL_2`, 3+ confirmations |
| Tether on Ethereum (`USDT`) | `usdterc20` | Ethereum (ERC-20) | `NOWPAYMENTS_USDT_ADDRESS` | `ETH_RPC_URL` (+ optional `ETH_RPC_URL_2`), 12+ confirmations |
| Solana (`SOL`) | `sol` | Solana | `NOWPAYMENTS_SOL_ADDRESS` | `SOL_RPC_URL` (Helius), finalized |
| USD Coin on Solana (`USDC_SOL`) | `usdcsol` | Solana (SPL token, mint `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`) | `NOWPAYMENTS_USDC_SOL_ADDRESS` | `SOL_RPC_URL` (Helius), finalized, exact mint |
| Tether on Solana (`USDT_SOL`) | `usdtsol` | Solana (SPL token, mint `Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB`) | `NOWPAYMENTS_USDT_SOL_ADDRESS` | `SOL_RPC_URL` (Helius), finalized, exact mint |

- The codes were checked against NOWPayments' public currency list (`GET /v1/currencies`), October 2026.
- The two mints were checked on Solana mainnet: both are SPL Token program mints with 6 decimals. Look-alike "USDC" / "USDT" tokens exist on Solana; only these two mints count.
- **A coin is offered only while its payout wallet variable holds a valid address** (`nowpayments.availableCoins`). Without one, NOWPayments would convert the payment and send it to another wallet, so TokenBlox hides the option and refuses orders for it.
- One Solana wallet holds SOL and its tokens, so the three Solana variables normally hold the same address. Setting only `NOWPAYMENTS_SOLANA_ADDRESS` also works for all three; a per-coin variable wins over it.
- A Solana payout address must be a wallet address (an ed25519 public key on the curve). A token account (associated token account or any other program-derived address), a token mint or a program is refused, because NOWPayments must send to the wallet and the token account is derived from it.

## 1. What the owner sets up

### In NOWPayments (already done unless noted)

- API key; IPN secret key.
- Payout wallets (Payment settings → Payout wallets), one per coin: BTC, USDT ERC-20 (`usdterc20`),
  SOL (`sol`), USDC Solana (`usdcsol`) and USDT Solana (`usdtsol`). The three Solana ones use the
  same Solana wallet address. **Custody off**, so each payment is forwarded to the wallet of its coin.
- **"Network fee optimisation" off** (it can route a payment to another wallet), and no automatic
  conversion: each coin must arrive as itself in its own wallet.
- Notification format: classic.
- **Instant payment notifications → IPN callback URL:** `https://tokenblox.site/api/payments/webhook/nowpayments`.
  - Not set yet.
  - If `PUBLIC_URL` is another address, use `<PUBLIC_URL>/api/payments/webhook/nowpayments`.
  - Admin → Finance → Payment providers shows the exact address. Every invoice also sends it, so the dashboard value is a fallback.
- Recommended: the underpayment tolerance ("partially paid" threshold) at 0, and wrong-asset auto-processing off. TokenBlox refuses an underpaid or wrong-coin payment anyway, but these settings keep NOWPayments' own status honest.
- Coins: BTC, USDT (ERC-20), SOL, USDC (Solana) and USDT (Solana) enabled for payments (Coin settings).

### Railway variables (server environment; never in code or chat)

| Variable | What | Secret |
|---|---|---|
| `NOWPAYMENTS_API_KEY` | API key | yes |
| `NOWPAYMENTS_IPN_SECRET` | IPN secret key | yes |
| `NOWPAYMENTS_BTC_ADDRESS` | The BTC payout wallet set in NOWPayments (public address) | no |
| `NOWPAYMENTS_USDT_ADDRESS` | The USDT ERC-20 payout wallet set in NOWPayments (public address) | no |
| `NOWPAYMENTS_SOL_ADDRESS` | The SOL payout wallet set in NOWPayments (public Solana wallet address) | no |
| `NOWPAYMENTS_USDC_SOL_ADDRESS` | The USDC (Solana) payout wallet set in NOWPayments (normally the same address) | no |
| `NOWPAYMENTS_USDT_SOL_ADDRESS` | The USDT (Solana) payout wallet set in NOWPayments (normally the same address) | no |
| `NOWPAYMENTS_SOLANA_ADDRESS` | Optional instead of the three above: one Solana address for all three Solana coins | no |
| `SOL_RPC_URL` | The Helius Solana mainnet RPC endpoint (`https://mainnet.helius-rpc.com/?api-key=…`) | yes (holds the Helius API key) |
| `NOWPAYMENTS_OWNER_TEST` | `1`: only the owner can buy (live test, works while Token sales are closed) | no |
| `NOWPAYMENTS_PUBLIC` | `1`: every player can buy (still only while Token sales are on). **Only after NOWPayments has confirmed in writing that TokenBlox's business (paid skill-based competitions, tournaments and withdrawable winnings) is approved.** | no |
| `NOWPAYMENTS_IPN_IPS` | Optional: comma-separated addresses NOWPayments sends notifications from (it gives the list on request). Others are refused. | no |
| `PUBLIC_URL` | Already set (`https://tokenblox.site`) | no |

`NOWPAYMENTS_API_BASE` is for tests only and is ignored in production.

For the settlement check (section 3), each chain needs to be readable:
- `ETH_RPC_URL` (and optionally `ETH_RPC_URL_2`) for USDT ERC-20 (the same variables the manual payouts use);
- `BTC_API_URL` and `BTC_API_URL_2` for Bitcoin (the same as the manual payouts);
- `SOL_RPC_URL` (Helius) for SOL, USDC and USDT on Solana. Owner decision, October 2026: **Helius only**. `SOL_RPC_URL_2` is not read (it can be deleted from Railway). Optional: `SOL_PRICE_SOURCES` (default `coinbase,kraken`) and `SOL_PRICE_MAX_SPREAD_PCT` (default 1) for the SOL price used by the reserve check.

Without them, the owner confirms by hand that each payment reached the wallet. Admin → Finance → NOWPayments lists, per coin, the variable it read, the address, and whether its settlement check is set up.

### Cloudflare

NOWPayments' notification requests must not be challenged. Add a rule that skips bot protection and managed challenges for the path `/api/payments/webhook/nowpayments`. If NOWPayments is challenged, no notification arrives and payments are only found when the owner adds their payment id by hand.

## 2. How a purchase works

1. **The order.** The player picks a package and one of the offered coins (each shown with its network) in the Wallet pop-up, and `POST /wallet/buy` makes the order.
   - Price, Tokens, fee and terms version are decided on the server.
   - Retrying the same purchase goes back to the same order while its invoice can be reused (one hour, and only while no payment for it is under way).
2. **The invoice.** `GET /wallet/orders/:id/pay` creates the NOWPayments invoice (`POST /v1/invoice`) and sends the player straight to NOWPayments' page in the same tab (no TokenBlox page in between). NOWPayments returns `https://nowpayments.io/payment/?iid=…`, and that address answers 301 to plain `http://nowpayments.io/payment?iid=…`; browsers apply the checkout form's `form-action` (`https://nowpayments.io`) to every redirect after the form is sent and refused that step ("Your browser did not open the secure payment page"). The redirect therefore uses the address that answers directly, `https://nowpayments.io/payment?iid=…` (`np.pageUrl`); the stored invoice address is unchanged. The invoice is:
   - `price_amount`: the order's exact USD total, `price_currency usd`;
   - `pay_currency` `btc`, `usdterc20`, `sol`, `usdcsol` or `usdtsol` (the buyer cannot switch coin or network);
   - `order_id`: the order id;
   - `is_fixed_rate: true`: the coin amount is locked for about 10 minutes, so a price move never makes the buyer underpay;
   - `is_fee_paid_by_user: true` (owner decision, October 2026: customers always pay every crypto payment fee): NOWPayments adds its service fee (1.5% for these payments) and the network fees to the amount the buyer sends, so the price itself is meant to reach TokenBlox. Fee paid by user always uses a fixed rate. NOWPayments' live answer usually does not repeat `is_fee_paid_by_user` (its own example answer leaves it out), so a missing value is accepted: each payment is checked for fees on top instead (below). An answer that names it must say true; false or anything else is refused before the buyer sees a payment page, and nothing is charged. (Until October 2026 a missing value was refused too, which stopped every real checkout.) Each payment is checked again: if NOWPayments' payment answer says the fee was not paid by the buyer, or the amount asked is not above the price in the coin, the owner is alerted (`nowpayments_fee_not_on_top`).
   - NOWPayments' estimate of the price in the coin without fees (`GET /v1/estimate`) is kept with the invoice, taken seconds before the buyer reaches NOWPayments' page (and again each time a waiting invoice is reopened). The Wallet pop-up says in one line that NOWPayments' service and network fees are added on top; NOWPayments' page shows the exact total before the buyer sends. The order page (Your orders) shows the price, the coin value, the fees and the status for tracking.
   - the notification address and the order page as the return addresses.
3. **The minimum.** NOWPayments' minimum for the coin (`GET /v1/min-amount`) is checked first. The Wallet pop-up knows each coin's current minimum: a coin the picked package is under says "Minimum about $X", and choosing it shows a short message without starting a payment. The server refuses such a package too, with the same short message ("… needs at least about $X at NOWPayments (its minimum). Choose another cryptocurrency or a larger package. No payment was started."). When the minimum was not known yet as the order was made, or NOWPayments refuses the invoice itself (`AMOUNT_MINIMAL_ERROR`), no invoice exists: the buyer goes back to the pop-up with that message, and the order is marked `nowpaymentsMinimum`, so its page says "No payment started" (never "Waiting for payment"), gives NOWPayments' current minimum for the coin, and offers the same package in another cryptocurrency or a larger package (a choice known to be under its minimum cannot be picked). The minimum is always NOWPayments' own; TokenBlox adds none and package prices do not change.
4. **Notifications.** NOWPayments posts to `/api/payments/webhook/nowpayments`. The signature (`x-nowpayments-sig`: HMAC-SHA512 with the IPN secret over the key-sorted JSON) is checked in constant time.
   - Unsigned, forged or altered notifications are refused (HTTP 401) and logged as security events.
   - A valid one is recorded, de-duplicated and **never credited from**.
5. **Confirmation.** The payout job (every minute) asks NOWPayments' API (`GET /v1/payment/:id`, with the API key) about every payment it knows. Tokens are credited once (event `nowpayments:<payment id>:paid`) only when all of these hold:
   - the status is `finished`;
   - the payment names this order and its invoice;
   - the price is exactly the order total in USD;
   - the coin is the one chosen;
   - the amount actually paid is at least the amount asked (exact, in coin units);
   - it is not a repeated deposit (`parent_payment_id` empty).

| NOWPayments status | What TokenBlox does |
|---|---|
| `waiting`, `confirming`, `confirmed`, `sending` | Waits; the order page shows the status |
| `finished`, all checks pass | Credits the Tokens once (instant when business funds cover them, else clearing) |
| `finished`, underpaid / repeated deposit / other coin, price, order or invoice | No Tokens; owner alerted; the money is recorded as **owed back** to the payer |
| `finished`, more than asked | Credits the order's Tokens; the extra is owed back |
| `finished`, a second payment for a paid order | Owed back, never a second credit |
| `partially_paid` | No Tokens; owed back; owner alerted. The payment stays watched for 7 days: if NOWPayments later reports it `finished` with the full amount, the order is credited once and the amount owed back is closed as used for the order (`applied`); if more arrives but it stays short, the same entry follows what arrived (one open amount per payment, never two) |
| `expired`, `failed` | Nothing credited; the order ends as failed a day after its invoice was made, once no payment is under way. A payment NOWPayments confirms later is still checked and credited once. |
| `refunded` after a credit | Owner alerted; the owner records the refund (section 4) |
| Unfinished after 7 days | Owner alerted once; no longer asked about |

## 3. Settlement (money reaching TokenBlox's wallet)

With custody off, `finished` means NOWPayments forwarded the money to the payout wallet. A credited payment counts as settled business money (`provider:nowpayments:settled`) once its payout transaction (`payout_hash`) is checked on the blockchain. The checks:
- the transaction pays TokenBlox's wallet of that coin at least what NOWPayments reported forwarding (`outcome_amount`), counting every order that names the same transaction;
- it is not older than the order;
- it has enough confirmations: USDT 12+ on every Ethereum node; Bitcoin 3+ on both APIs, in the same block; Solana finalized.

**Solana (`lib/solCheck.js`, its own code, nothing shared with the Ethereum or Bitcoin checks), on Helius alone.** A payout counts only when Helius reports:
- that the endpoint is Solana mainnet (genesis hash; a devnet endpoint would show free test SOL);
- the transaction at commitment `finalized` (`getTransaction`, `jsonParsed`) with no error, carrying the expected signature, and the same finality, slot and no error from `getSignatureStatuses`;
- the wallet's net change across all its accounts went up: USDC / USDT: the sum of its token balances of exactly that coin's mint under the SPL Token program after the transaction, less the same sum before it (an account closed in the transaction counts as gone, so moving tokens between the wallet's own accounts is zero; a look-alike token, another mint, Token-2022, another owner never count; USDT sent where USDC was ordered never counts); SOL: the wallet account's lamports plus those of every token account it owns (so rent returned by closing its own token account is not income);
- the amount is at least what NOWPayments reported forwarding for every order that names the transaction;
- the block time is not older than the order.

Helius not answering, slow, answering an error, not on mainnet, or answers that disagree leave the payment unsettled and it is asked again on the next run; nothing is ever assumed. A transaction that fails these checks is set aside for the owner. Solana signatures are base58 and compared exactly (case matters). One provider means TokenBlox trusts Helius' answers; the owner can still compare a payout on a block explorer (Solscan) before confirming anything by hand.

**Fees are the buyer's; TokenBlox checks every payment anyway.** NOWPayments does not promise in writing that the forwarded amount always equals the price (network fees are estimated when the payment is made). So each credited payment compares what NOWPayments forwarded (`outcome_amount`, then proven on the chain) with the price in the coin recorded with the invoice:
- the full price or more arrived: TokenBlox's cost is $0, settled money is the full price, no fee line is booked;
- less arrived, or the figures cannot be verified (paid, asked or forwarded missing or not adding up, no recorded price in the coin), or the fees were not paid on top (NOWPayments says so, or the amount asked is not above the price): **strict hold** (owner decision, October 2026: customers pay every fee; no automatic tolerance). The hold records why (`why`: shortfall / unverified / fees). Nothing is credited; the payment is held (one hold per payment in `order.nowpayments.holds[]`: when several payments of one order are held, each keeps its own hold, evidence and decision, and no later payment, repeated notification, repeated deposit or job run overwrites another; a single `shortfallHold` saved earlier is still read), the owner is alerted (`nowpayments_shortfall_hold`) and the buyer is told only that the payment is being reviewed. The order does not expire while held. The owner decides in Admin → Finance → NOWPayments → *Held*: **Credit** (never from the saved answer: the payout job asks NOWPayments for the payment again and adds the Tokens only when it is still `finished` with the same identity and amounts and passes every check; refunded, changed, unknown to NOWPayments or failing → the credit is not applied, the owner is told and the hold stays open; no answer → it waits for the next run; then the order's Tokens are added; the difference, valued at the price's own rate and rounded up, is booked openly as `expense:provider_fees` with the settlement) or **Refuse** (no Tokens; exactly what arrived is owed back to the payer: NOWPayments' reported `actually_paid` when it is a valid amount above 0, otherwise the amount the owner found in NOWPayments or the wallet, which must equal a valid reported figure; while the amount is not known the refusal is not recorded and the payment stays held with all its evidence; the order fails only once none of its payments is still held or under way). Each decision names the payment it is for (Admin → Finance lists every held payment on its own row). The fee-free reference is NOWPayments' own estimate taken nearest to the moment NOWPayments froze the rate: it is taken when the invoice is made and again each time the buyer presses Continue to NOWPayments (seconds before NOWPayments creates the payment and freezes its rate for 10 minutes), and each payment is compared with the estimate taken last before its `created_at` (`np.priceReference`). NOWPayments' API does not report the frozen fee-free amount itself for invoice payments, so this is the closest locked price available; a price move of BTC or SOL between opening the order page and paying no longer looks like a shortfall. The rule stays strict: a payment made long after the last estimate (an old link) is compared with that estimate and can still be held;
- figures missing or inconsistent: the owner enters the shortfall by hand before the payment settles.
A payment that covers the price but not the fees is underpaid: no Tokens, the money is owed back. Fees the buyer's own wallet or exchange takes when sending are the buyer's too.
The site's "Payment fee" setting (surcharge or absorb) never applies to NOWPayments (`customerPaysFees`), so the buyer is never charged twice and TokenBlox never sets money aside for a fee it does not pay.

When the checks are not set up, or a payout was set aside, the owner confirms in Admin → Finance → NOWPayments that the payment reached the wallet (with the transaction). Tokens then become usable after the clearing window (0 days by default).

The payout wallets are also read by the reserve check (`lib/holdings.js`, with `PAYOUT_FROM_ADDRESS`, `PAYOUT_BTC_FROM_ADDRESSES` and `RESERVE_*`; the Solana wallet through Helius: finalized SOL at the lower of two SOL prices, plus USDC and USDT of their mints at $1). Money credited but not settled yet, and money owed back to payers, is taken out of that reading.

## 4. Owner tools (Admin → Finance → NOWPayments; owner + fresh two-step code, audited)

| Tool | When |
|---|---|
| Held: credit / refuse | Less than the price arrived (strict hold): credit the order (the difference becomes a provider fee) or refuse it (what arrived is owed back). Owner only, a reason, once per hold |
| Record shortfall | Whether the full price arrived was unclear: enter how much of the price did not arrive ($0 when it all arrived) |
| It reached the wallet: settle | The blockchain check is not set up, or a payout was set aside after you checked it |
| Check again | A set-aside payout should be checked again |
| Record refund made by hand | You returned a paid order's money from the wallet: the normal refund rules take the Tokens back (spent Tokens become a debt with a payment hold) |
| Record returned | You returned money owed back to a payer (with the transaction) |
| Check this payment id | A buyer says they paid but no payment shows (a lost notification). Enter the payment id from the NOWPayments dashboard; NOWPayments' answer must still name the order, price and coin. You can also resend the notification from the dashboard. |

TokenBlox never asks NOWPayments to send money: no payouts, conversions or custody calls, and the dashboard login (JWT) is never stored.

## 5. Moving from Plisio

Plisio was removed in the same change. Nothing it recorded is deleted:
- orders, payment events, ledger and journal entries (`provider:plisio:*`), refunds, holds and audit history stay as they were;
- old orders read "Crypto (Plisio)";
- an unpaid Plisio order says checkout is discontinued and to contact Support with the order number.

**Before deploying** (the old code still runs):
1. In Railway, remove `PLISIO_PUBLIC` and `PLISIO_OWNER_TEST`, and keep `PLISIO_SECRET_KEY`. No new Plisio invoices are made, but Plisio's job keeps confirming the open ones for up to 3 days.
2. Wait at least 24 hours (Plisio invoices last at most a day).
3. In Admin → Finance → Plisio settlement, check:
   - open invoices;
   - confirmed but unsettled payments;
   - money owed back to payers.
4. Withdraw the Plisio balance to a TokenBlox wallet that the reserve check reads.

**After deploying**, Admin → Finance → **Plisio history** (shown while anything is open) lets the owner, without contacting Plisio:
- record a fee;
- settle a confirmed payment once its money left Plisio;
- record a refund made by hand;
- record money owed back as returned.

**Railway variables that can be deleted after the deploy:**
- `PLISIO_SECRET_KEY`
- `PLISIO_PUBLIC`
- `PLISIO_OWNER_TEST`
- `PLISIO_API_BASE`
- `PLISIO_EXPIRE_MIN`
- `PLISIO_CALLBACK_IPS`

Nothing reads them any more. Keep `PUBLIC_URL`.

Settings that are no longer used stay in the data and do nothing:
- `settings.finance.plisioHeldCapCents`;
- `providerFees.plisio` and any `providerFees.nowpayments`: NOWPayments' fees are the buyer's, so no fee estimate is used for it.

## 6. Going live (owner)

1. Set the Railway variables in section 1 with `NOWPAYMENTS_OWNER_TEST=1`, and the IPN callback URL in NOWPayments.
2. Add the Cloudflare skip rule.
3. Check Admin → Finance → NOWPayments: every coin shows its address and variable, and a set-up settlement check. Then buy the smallest package once with each of the five options. Check that each order is credited, and that it settles: Admin → Finance → NOWPayments shows "Settled", and the money is in the payout wallets.
4. Once NOWPayments has confirmed the merchant approval in writing, set `NOWPAYMENTS_PUBLIC=1` and switch Token sales on.

## 7. Tests

| Command | What it covers |
|---|---|
| `npm run test:nowpayments` | Signatures, notifications, the invoice, the minimum, every status and mismatch, fees, the payout wallet variables, all five options end to end (credit once, settle once, fees, shortfalls), Bitcoin and Solana (Helius) settlement proof including every refusal, wrong-network payments, the job, owner tools, reserve reading |
| `npm run test:launch` | In memory and on the real server: every payment outcome, settlement proven on a stand-in Ethereum, cash matches, manual payouts |
| `npm run test:payment-retry` | Retries, cancel, pacing |
| `npm run test:plisio-removal` | Plisio removed; history intact; Plisio history tools |
| `npm run test:flows` | Chromium checkout reaching nowpayments.io |
