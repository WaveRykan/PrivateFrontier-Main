# Xsolla setup (TokenBlox, project 317537)

The code is in `lib/xsolla.js`. It is off until the variables below are set, and real payments stay off until Admin → Finance's launch checklist is complete.

Put credentials only in Railway (or Base44) environment variables. Never put them in the repository or in a page.

## Environment variables

| Variable | Value | Where to find it |
|---|---|---|
| `XSOLLA_PROJECT_ID` | `317537` | Publisher Account → your project |
| `XSOLLA_MERCHANT_ID` | your merchant ID (numbers) | Publisher Account → Company settings → Company |
| `XSOLLA_API_KEY` | the API key you created | Company settings (or Project settings) → API keys. It is shown only once. |
| `XSOLLA_WEBHOOK_SECRET` | the project's webhook secret key | Project → Webhooks (also called Payments settings → Webhooks) |
| `XSOLLA_SANDBOX` | `1` while testing | Sandbox Pay Station and test (dry-run) payments only. It is ignored when `NODE_ENV=production`, so production never runs on the sandbox. |
| `TOKENBLOX_SANDBOX` | `1` while testing (development or preview only) | Opens the Buy Tokens page before the launch checklist is complete. |
| `PUBLIC_URL` | for example `https://tokenblox.site` | Used for the return address after payment. |
| `XSOLLA_IP_CHECK` | `1` (optional) | Also requires Xsolla's published webhook addresses. Use it only when `TRUST_PROXY` gives the real client IP. |

## Webhook URL to enter in Xsolla

`https://<your site>/api/payments/webhook/xsolla`

For example `https://tokenblox.site/api/payments/webhook/xsolla`.

## How it works

1. **Order.** The player picks a package. The server creates the order with the price, fee and tax.
2. **Checkout.**
   - `GET /wallet/orders/<id>/pay` creates a server-side Pay Station token (`POST /merchant/v2/merchants/<merchant>/token`).
   - The token carries `settings.project_id`, `settings.external_id = <order id>`, `purchase.checkout` (the server's amount in USD) and `settings.mode = sandbox` while testing.
   - The player is sent to `https://sandbox-secure.xsolla.com/paystation4/?token=…`, or `secure.xsolla.com` when live.
   - The token is reused for 23 hours. The browser never sees a key.
3. **Webhook.**
   - Every webhook needs `Authorization: Signature <sha1(raw body + webhook secret)>`, compared in constant time (Xsolla's official SDK method).
   - Otherwise the answer is `400 {"error":{"code":"INVALID_SIGNATURE"}}`.
   - Webhooks for another project are refused.
4. **Notification types.**
   - `user_validation`: answers 204, or 400 `INVALID_USER`.
   - `payment`:
     - is applied only when `transaction.external_id` is our order, and `purchase.checkout` amount and currency equal the order total;
     - is applied only when the payment is a test payment exactly while sandbox is on;
     - becomes backed Tokens: usable at once when business funds cover them, otherwise clearing.
   - `refund`: refund code 2 counts as a chargeback; other codes as a refund. The Tokens are taken back, the spent part is recorded as an exposure, and the account goes on hold with an alert.
   - `afs_reject`: the order fails.
   - `dispute`: opened puts a hold; won releases it. A lost dispute arrives as a refund with code 2.
   - `partial_refund`: a hold and an alert for the owner to review.
   - Other types answer 204 and are ignored.
5. **Duplicates.**
   - Each Xsolla transaction and event is applied once (`xsolla:<transaction>:<type>`). It is unique in JSON and in PostgreSQL.
   - A second transaction for an order that is already paid is refused.
   - A resent webhook gets 204 and changes nothing.
6. **Settlement.** Xsolla payments count as clearing money (not cash) until the owner confirms an Xsolla payout report in Admin → Finance → Payment providers. That form takes the date, the report reference and Xsolla's fee %. The fee becomes a TokenBlox cost and never reduces what players are owed.
7. **Refunds by the owner.**
   - Admin → Finance → Orders → Refund queues the refund.
   - The background job sends it once (`PUT …/reports/transactions/<id>/refund`).
   - The refund is applied only when Xsolla's signed refund webhook arrives.
   - If no answer comes back, the refund becomes `unknown` and is never resent.
8. **Records.**
   - Orders, events, the ledger and the journal are written in the same request. With `FINANCE_DATABASE_URL` set, they commit to PostgreSQL in one transaction.
   - The purchases appear in the player's Transactions page, Admin → Finance and Admin → Analytics, including the CSV exports.

## Tests

- `npm run test:xsolla`: the real server, sandbox mode, signed webhooks and a local stand-in for Xsolla's API.
- `npm run test:financepg`: includes an Xsolla scenario on real PostgreSQL.

## Needed from Xsolla to finish

1. **The merchant ID.** It is required with the API key for server-side tokens and refunds.
2. **The webhook secret key.** Then enter the webhook URL above in Publisher Account.
3. **Sandbox testers.** Add the testers under Company settings → Users. Sandbox payments only work for those users.
4. **Notification types.** Confirm or turn on `refund`, `afs_reject` and `dispute` notifications (dispute and anti-fraud usually need the Customer Success Manager), and `partial_refund` if used.
5. **Token API version.** Confirm the project uses the Pay Station token API with `purchase.checkout`, without catalog items. If Xsolla requires catalog SKUs (the v3 `admin/payment/token` API), TokenBlox's packages must be created as Xsolla items, and the adapter switches to SKUs.
6. **Payout schedule and fee.** These are needed for the payout confirmation.
7. **Going live.** This needs the signed Xsolla contract and Xsolla's approval of the business model. Real payments stay disabled until then and until the owner switches real money on.
