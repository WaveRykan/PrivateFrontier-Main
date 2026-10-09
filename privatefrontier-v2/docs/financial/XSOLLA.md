# Xsolla setup (TokenBlox, project 317537)

The code is in `lib/xsolla.js`. It is off until the variables below are set. Real payments stay off until Admin → Finance's launch checklist is complete and the owner switches real money on.

Everything here comes from Xsolla's official documentation (developers.xsolla.com, read October 2026) and Xsolla's official SDK:

- Catalog API, "Create payment token for purchase";
- combined webhooks, "Successful payment for order" and "Order cancellation (with payment and transaction details)";
- Pay Station API: refund, transaction details, payouts and test chargebacks;
- `xsolla-sdk-php` `WebhookAuthenticator`.

## 1. Which Xsolla APIs TokenBlox uses (verified)

| Purpose | Xsolla call | Login (Basic auth) | Key needed |
|---|---|---|---|
| Checkout | `POST https://store.xsolla.com/api/v3/project/317537/admin/payment/token` | `project_id:api_key` | a key valid for the project |
| Refund | `PUT https://api.xsolla.com/merchant/v2/merchants/{merchant_id}/reports/transactions/{transaction_id}/refund` | `merchant_id:api_key` | **company-wide** key |
| Transaction check | `GET …/merchants/{merchant_id}/reports/transactions/{transaction_id}/details` | `merchant_id:api_key` | **company-wide** key |
| Payout report | `GET …/merchants/{merchant_id}/reports/transfers?status=paid` | `merchant_id:api_key` | **company-wide** key |
| Sandbox chargeback (testing) | `POST …/merchants/{merchant_id}/projects/317537/payments/{transaction_id}/chargeback` | `merchant_id:api_key` | company-wide key, Financial manager role |

**Pay Station API version.** The older Pay Station token (`POST /merchant/v2/merchants/{merchant_id}/token`) no longer documents a free `purchase.checkout` amount. Its purchase object documents only subscriptions and loot boxes.

The documented server-side purchase is therefore the **Catalog API v3 token for catalog items**. TokenBlox now uses it. Each Token package must exist in Xsolla as an item with the same USD price. The token carries:

- `sandbox: true` while testing;
- `settings.external_id`, set to the TokenBlox order;
- `settings.currency: USD`;
- `settings.return_url`.

The Xsolla `order_id` it returns is stored on the order and must match the webhooks.

**API key permissions.** Xsolla's documentation says: *"If a required API call doesn't include the project_id path parameter, use an API key that is valid across all company projects."*

- A project-only key is enough for checkout.
- Refunds, transaction checks and payout reconciliation need a **company-wide key** (Company settings → API keys).
- Create one company-wide key and use it as `XSOLLA_API_KEY`.

## 2. Environment variables (server only; never in GitHub or in a page)

| Variable | Value |
|---|---|
| `XSOLLA_PROJECT_ID` | `317537` |
| `XSOLLA_API_KEY` | the **company-wide** API key (Company settings → API keys) |
| `XSOLLA_WEBHOOK_SECRET` | Project → Webhooks → secret key |
| `XSOLLA_MERCHANT_ID` | Company settings → Company (also visible in `publisher.xsolla.com/<merchant_id>`) |
| `XSOLLA_SANDBOX` | `1` while testing (ignored when `NODE_ENV=production`) |
| `XSOLLA_SKU_PREFIX` | optional. Defaults to `tokenblox_`, so package `pkg_20` is SKU `tokenblox_pkg_20`. A SKU can also be set per package in Admin → Finance → Token packages (the *Xsolla SKU* column). |
| `XSOLLA_DEFAULT_COUNTRY` | optional two-letter country used when a buyer has no country of residence and no public IPv4 (the buyer can still change it on the payment page). In sandbox mode the fallback is `US`. |
| `PUBLIC_URL` | the site address (return address after payment) |
| `XSOLLA_IP_CHECK` | optional `1`. Also requires Xsolla's webhook addresses. Use it only with a correct `TRUST_PROXY`. |

**Webhook URL:** `https://<site>/api/payments/webhook/xsolla`

**Catalog items to create:** Admin → Finance → Payment providers lists the exact SKUs and prices for the current packages. **Check Xsolla setup** (same panel) asks Xsolla's Catalog API for each item. It reports a missing SKU, a disabled item, or a USD price that differs, and lists recent checkout errors with Xsolla's request id.

### Buyer country (required by Xsolla)

Xsolla's token call needs `user.country.value` **or** an `X-User-Ip` header with the buyer's IPv4. Without one, Pay Station answers `422 [0401-2000]: Exception with PayStation service`. TokenBlox sends, in this order:

1. the player's country of residence (Settings);
2. the country from the verified Cloudflare edge;
3. the player's public IPv4;
4. `XSOLLA_DEFAULT_COUNTRY`;
5. in the sandbox only, `US`.

Private addresses, Railway's internal `100.64.0.0/10` and IPv6 are never sent. Without any of these, the player is asked to set a country of residence. On Railway, the player's public address is read from `X-Real-IP` (`TRUST_PROXY` set to `auto` or `railway`).

## 3. Webhooks: both formats, one result

Every webhook must carry `Authorization: Signature <sha1(raw body + webhook secret)>`, compared in constant time. Otherwise the answer is `400 {"error":{"code":"INVALID_SIGNATURE"}}`.

Projects registered after 22 January 2025, like ours, get **combined webhooks**:

| Xsolla sends | Inside | TokenBlox does |
|---|---|---|
| `order_paid` | `billing.notification_type = payment`; `billing.transaction.{id, external_id, dry_run}`; `billing.payment_details` (payment, payout, Xsolla fee …); `order.{id, mode, currency_type, currency, amount}`; `user.external_id` | credits the package as backed Tokens (instant when business funds cover it, otherwise clearing), once |
| `order_canceled` | `billing.notification_type = refund`; `billing.refund_details.{code, reason, author}` | code 2 → chargeback; any other code → refund. If nothing was credited yet (for example code 4, potential fraud), the order just fails. |
| `user_validation` | `user.id` | 204 if the player exists, else 400 `INVALID_USER` |

Older projects get separate `payment` / `refund` webhooks. `order_paid` / `order_canceled` *without* `billing` only repeat the item side. Both formats are supported.

`afs_reject`, `dispute` (opened puts a hold, won releases it) and `partial_refund` (hold for the owner) are handled when they arrive.

A payment is applied only when **all** of these match:

- the order (`billing.transaction.external_id`, and `order.id` against the stored Xsolla order id);
- the buyer (`user.external_id`);
- the project;
- `order.currency_type = real`, `order.currency = USD`, and `order.amount` equal to the package price;
- test or real: `order.mode` and `dry_run` must agree with each other and with this server's mode.

**No double credit or double refund.**

- Every event is keyed by Xsolla's transaction id: `xsolla:<transaction>:payment` and `xsolla:<transaction>:refund`.
- Retries, parallel copies, and the same transaction arriving in both formats are applied once. This key is also unique in PostgreSQL.
- Once an order is paid, any other transaction for it is refused.
- A refused event is kept for review. The identical event sent again stays refused (400). Different content is checked afresh, so a bad message can never block the genuine one.
- Order states only move forward. A refunded order can't be refunded or charged back again.

Xsolla's documented example payloads are stored in `scripts/fixtures/xsolla/` and are used by the tests.

## 4. Settlement: only verified payouts count

Xsolla payments are **clearing money** and never count as settled cash. In Admin → Finance → Payment providers → *Verify Xsolla payout*, the owner enters the payout reference and its period. The background job then does two checks:

1. **Payout.** It reads Xsolla's payout report (`status=paid`). The payout must be listed as paid with that reference. Otherwise nothing is settled, the run is marked refused, and an alert is raised.
2. **Transactions.** It re-checks every captured Xsolla order in the period with Xsolla's transaction details. Each one must have:
   - status `done`;
   - our project and our user;
   - a USD payout amount.

   Anything else (refunded, unknown, another user) is skipped and listed.

Verified orders become settled. The fee booked is what Xsolla really kept (order total − Xsolla's payout amount). What players are owed never changes.

Xsolla does not publish the field list of the payout report. TokenBlox therefore accepts a payout only when an entry in Xsolla's *paid* payouts carries the owner's reference. Check this against the first real payout report.

## 5. Running a real Xsolla sandbox test (isolated development environment)

Never use production for this. Use the Base44 sandbox (`docker compose -f docker-compose.base44.yml up`), or a separate Railway environment with its own database volume and `NODE_ENV` not set to `production`.

1. **Xsolla Publisher Account (project 317537).**
   1. Catalog → create one virtual item per package, using the SKUs from Admin → Finance → Payment providers (`tokenblox_pkg_<id>`), with the same USD price.
   2. Company settings → API keys → create a **company-wide** key. Copy it once.
   3. Project → Webhooks → set the URL `https://<dev host>/api/payments/webhook/xsolla`, copy the secret key, and turn webhooks on.
   4. Company settings → Users → add every tester. Sandbox payments only work for these users.
2. **Development environment variables (dev only):**

   ```text
   XSOLLA_PROJECT_ID=317537
   XSOLLA_MERCHANT_ID=<merchant id>
   XSOLLA_API_KEY=<company-wide key>
   XSOLLA_WEBHOOK_SECRET=<secret>
   XSOLLA_SANDBOX=1
   TOKENBLOX_SANDBOX=1
   TESTPAY_WEBHOOK_SECRET=<any 16+ characters>
   PUBLIC_URL=https://<dev host>
   ```

   The test provider (`TESTPAY_WEBHOOK_SECRET`) is only for paying test business money in, because Xsolla sells fixed packages.
3. **Make the dev server reachable over HTTPS** so Xsolla can deliver webhooks. On Base44 that is `https://3000-$BASE44_PUBLIC_HOST_SUFFIX/`. Elsewhere, use a tunnel such as `cloudflared tunnel --url http://localhost:3000`, and put that address in `PUBLIC_URL` and in the Xsolla webhook URL.
4. **Business money.**
   1. Sign in as the owner and set up two-step codes in Admin → Finance.
   2. Pay business money in (Admin → Finance → *Pay business money in*).
   3. Click *Pay with a test card* on the order.
   4. Settle it in the Sandbox panel. Without settled business money, purchases arrive as "clearing".
5. **Buy.**
   1. As a tester, open Buy Tokens, choose a package and *Card, PayPal or local method (Xsolla)*.
   2. You are sent to `sandbox-secure.xsolla.com`. Pay with one of Xsolla's sandbox test cards (Xsolla documentation → Testing → test cards).
   3. Within seconds, the `order_paid` webhook arrives. The order page shows Paid, and the wallet shows the Tokens.
6. **Check** Admin → Finance → Orders (status, Xsolla transaction id), Transactions, Admin → Analytics, and Admin → Security events (for any refused webhook).
7. **Refund.** Admin → Finance → Orders → Refund. TokenBlox calls Xsolla's refund API once. Xsolla's `order_canceled` then applies it.
8. **Chargeback (sandbox only).** Run the following from your own terminal. It needs a Financial manager role. Do not commit or paste the key anywhere:

   ```text
   curl -X POST -u <merchant_id>:<api_key> https://api.xsolla.com/merchant/v2/merchants/<merchant_id>/projects/317537/payments/<transaction_id>/chargeback
   ```

   Xsolla then sends `order_canceled` with refund code 2. TokenBlox applies the chargeback with a hold and an alert.
9. **Repeat a webhook.** Xsolla's webhook log in Publisher Account can resend one. The order must not change again.

Sandbox payments are never paid out, so the payout verification can only be tested with a real payout. The automated test (`npm run test:xsolla`) covers it with a stand-in.

## 6. Tests

- `npm run test:xsolla`: 19 steps over HTTP on the real server in sandbox mode. It uses Xsolla's documented combined payloads, signed webhooks, and a stand-in for the Catalog token, refund, transaction-details and payout-report APIs.
- `npm run test:financepg`: the `xsolla` scenario sends the combined payloads to real PostgreSQL.

## 7. Checkout diagnostic (error 422 / 0401-2000)

`0401-2000 Exception with PayStation service` is not in Xsolla's published error list: the
Store service accepted the request and Pay Station refused to create the payment. To tell a
TokenBlox problem from an Xsolla one, the owner opens **Admin → Finance → Xsolla → Diagnose
checkout** (`/admin/finance/xsolla/diagnose`). With the server's own credentials it asks for a
token in six ways for the first package and shows Xsolla's answer and request ID for each:

| Request | Shows |
|---|---|
| Xsolla's minimal example with a country | whether Pay Station works at all |
| minimal example with the buyer's public IP | whether the IP route works |
| minimal example, country US | whether it depends on the country |
| TokenBlox's full request | what checkout sends |
| full request without `custom_parameters` / without `settings` | which optional part Xsolla refuses |

Verdicts: **Checkout works**; **Fixable in TokenBlox** (choose the request profile Xsolla
accepts on the same page, `settings.finance.xsollaRequestProfile`; webhooks still match orders
through Xsolla's order id); **Needs Xsolla** (even the minimal documented example fails: the
page shows a ready message for Xsolla Support with the request IDs). Each run creates only an
unpaid order at Xsolla and is kept in `finance.xsollaDiagnostics`.

## 8. Going live (Token sales)

Token sales open on their own, before cash play (`financeAdmin.tokenSalesActive`). Admin →
Finance → **Token sales: conditions** must all be ticked, then the owner presses Start:

1. Xsolla LIVE credentials on the production server: `XSOLLA_PROJECT_ID`, `XSOLLA_MERCHANT_ID`,
   `XSOLLA_API_KEY` (company-wide), `XSOLLA_WEBHOOK_SECRET`, and **no** `XSOLLA_SANDBOX`.
2. Xsolla's written approval (agreement signed, project live) recorded by the owner.
3. At least one country allows "Buying Tokens" (Admin → Countries).
4. Buyer countries from Cloudflare: `TRUST_PROXY=cloudflare`, `CF_EDGE_SECRET` (24+ characters)
   and a Cloudflare Transform Rule that adds the header `X-TokenBlox-Edge: <CF_EDGE_SECRET>`.
5. PostgreSQL for finance records (`FINANCE_DATABASE_URL`, Railway PostgreSQL).
6. The owner's two-step codes.

In Xsolla Publisher Account: the webhook URL `https://tokenblox.site/api/payments/webhook/xsolla`
with the same secret, the live catalog items with the package SKUs and USD prices, and the
payment methods to offer (cards, PayPal, Apple Pay, Google Pay, local methods). Cash-prize
matches and withdrawals stay off: they need the full launch conditions (payout provider,
identity checks, legal approval).

## 9. Still needed from Xsolla

1. **The merchant ID, a company-wide API key and the webhook secret.**
2. **Catalog items** for the packages (SKUs above), priced in USD.
3. **Sandbox testers** added to the company.
4. **Confirmation of the payout report.** That it lists payouts with a reference TokenBlox can match, and what the field names are.
5. **Notification types.** Confirmation that `dispute` and anti-fraud notifications are enabled if you want them (usually through the Customer Success Manager).
6. **Going live.** This needs the signed agreement and Xsolla's approval of the business model. Real payments stay disabled until then and until the owner switches real money on.
