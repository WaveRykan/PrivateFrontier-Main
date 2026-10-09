# TokenBlox money system: connected end to end

Status of branch `claude/gallant-gates-n4fpqg-fin11-connected` (October 2026). Not merged, not deployed. Real money is still off in production.

Legal and regulatory work is deferred by the owner's instruction. This document lists only:

- technical work; and
- the external items (credentials, provider approvals) the owner has to supply.

## 1. One accounting system

Every money feature writes to the same two records. There are no side balances.

**The sealed Token ledger.** It has three funding pools:

- `funded` — backed Tokens;
- `funded_pending` — backed, but the payment is still clearing;
- `promo` — legacy Tokens. These are unbacked and frozen by default.

**The double-entry USD journal.** It holds:

- player backing;
- Real Money wallets;
- match escrow;
- reserves;
- revenue, costs and owner capital;
- provider clearing and settled money.

The two records are tied together, and the integrity check enforces it (`backing_mismatch`). Each Token in `funded` or `funded_pending` has exactly $1 recorded in `player:<id>:token_backing`.

| Feature | Connected through | Tested by |
|---|---|---|
| Token purchase (provider) | `payments.createOrder` → provider event → `applyVerified` → instant `funded` or `funded_pending` | finance, economy, workflow, paydo |
| PayDo | `lib/paydo.js`: invoice, IPN hint, API-confirmed event, reconciliation, settlement, refunds | paydo |
| Sandbox provider | `lib/sandbox.js`: signed `testpay` events through the same handler | workflow |
| Paid gift cards | order → hashed and encrypted code → redemption moves the card's backing to the redeemer | economy, workflow |
| Staff and owner gift cards | value set aside from business funds or a staff budget when created | giftcards, economy |
| Reseller gift cards (Kinguin-style) | inactive inventory → CSV export → owner activates sold codes, backed from business funds | economy 42 |
| Token wallet | pools, spend order, `spendable` excludes frozen legacy Tokens | finance |
| Real Money wallet | `player:<id>:cash:available/hold/withdrawal` | economy, workflow |
| Cash matches (default while legacy is frozen) | `lockEntry` → `cash.lockStake` → escrow → `settleCash` (fee) → hold → available | v9, economy, workflow |
| Tournaments and giveaways | prize set aside before it is promised (`fundPrize`, `reserve`) | economy, tournaments |
| Shop and VIP | `economy.sell` (one order per request key, deferred → revenue, VIP earned daily) | economy, workflow |
| Tips (VIP only) | `finance.transfer` (backing moves); one per request key; refused on a hold | economy, workflow |
| Owner grants and staff budgets | business funds → `reserved:staff:<id>` → `staffGrant` | finance, workflow |
| Withdrawals and payouts | reserved at once → review rules → processing saved before sending → verified answer | economy, workflow |
| Refunds and chargebacks | take back what is left; shortfall → exposure, hold, alert | finance, economy, workflow, paydo |
| Reserves | settled money only ≥ obligations × 120% + chargeback reserve; `open()` closes cash features when short | economy, workflow |
| PostgreSQL | every request's money changes in one SERIALIZABLE transaction before the JSON file | financepg |
| Admin → Finance and Analytics | read the same ledger and journal; owner actions need a fresh two-step code | site, workflow |

## 2. Decisions applied

- **Instant Tokens.** A confirmed payment gives usable `funded` Tokens at once, but only when available business funds cover the order with the reserve. Otherwise the Tokens arrive as `funded_pending` and become usable when the payment settles. `clearingDays` now defaults to 0.
- **Clearing money is never treated as settled cash.** Reserves count only settled money.
- **Legacy Tokens are frozen by default.** They can't be used for VIP, the shop, matches, tips or transfers. Only the owner can remove them.
- **No new unbacked Tokens.** The audit of old payments, prizes and gift cards is still for the owner to approve. It uses `scripts/finance-legacy-review.js` and the migration plan.
- **Tipping is VIP only.**
  - Anyone can receive a tip.
  - The exact backing moves with the Tokens. A tip is never revenue.
  - Duplicate tips are refused.
  - The daily limit and the same-network block apply.
  - A sender on a payment hold can't tip.
- **The owner's example works as specified.** One player stakes 5 backed Tokens, the other stakes $5 of Real Money. The winner gets $9 and the fee is $1. This is tested over HTTP.

## 3. Fixed in this round

| Problem | Fix |
|---|---|
| Two quick tip clicks sent two tips | The tip id is derived from the form's request key. |
| Teammate cover and Rematch/Double in cash matches checked the country without the player's request | Each player is checked with their own request when they join or vote. Before this fix, every rematch would have failed the country check in production. |
| The payout-method cooldown blocked a player's first withdrawal | The cooldown now applies only when the method changes. |
| The owner could not remove frozen legacy Tokens | Fixed: removal is allowed through the `includeFrozen` flag on an `admin_adjustment` debit. |
| The wallet still offered free Token requests and a disabled Withdraw button | It now shows the real Buy Tokens flow, identity, payout method and withdrawal terms. Each is asked once. |
| No way to run the whole money flow before launch | Sandbox mode, the preview harness and the HTTP workflow test. |

## 4. Tests

`npm run verify` runs 17 suites, all passing:

- `check`, `badwords`, `finance`, `economy` (31 groups), `paydo` (10 groups);
- `financepg`: real PostgreSQL 16, 8 scenarios plus a two-server race;
- `v9`, `homepage`, `tournaments`, `giftcards`, `admin`, `progression`, `security`, `ledgerkey`, `clientip`;
- `site`: 180 pages and 29 flows;
- `workflow`: 16 money workflows over HTTP on the real server.

The workflow suite covers these flows:

| Flow | What it covers |
|---|---|
| Failed payment | No Tokens are credited, and the order can't be paid later. |
| Insufficient reserves | The Tokens wait, and cash matches stay closed. |
| Owner deposit | The deposit is paid and settled, and the provider fee is booked as a cost. |
| Instant Tokens | Usable at once when reserves cover them. |
| Duplicate and forged webhooks | A duplicate is ignored, and a forged one fails the signature check. |
| Concurrent payment of one order | Only one payment is captured. |
| Purchase → cash match → win | Includes concurrent joins (only one succeeds), the hold, and a restart after the hold period. |
| The owner's example | 5 backed Tokens + $5 Real Money → $9 to the winner, $1 fee. |
| Withdrawal | Identity asked once, payout method, five identical requests make one withdrawal, payout tick, confirmation, a single payment. |
| Purchase → VIP → tip | Non-VIP players refused; double tips refused. |
| Shop | Revenue and analytics. |
| Paid gift card | Redeem, play a match, cancel and get the refund. |
| Staff funding | Owner funding → staff budget → grant, with the over-budget case refused. |
| Chargeback after spending | Hold and alert, plus a refund. |
| Crash | SIGKILL during writes, restart, then integrity, backing and journal checks. |

Tournament prize funding and PostgreSQL recovery are covered by `economy` and `financepg`.

## 5. Needs credentials or approval (external, deferred)

### PayDo payments

The owner adds three values in the Railway environment variables (never in the repository):

- `PAYDO_PUBLIC_KEY` and `PAYDO_SECRET_KEY` (Projects → project details);
- `PAYDO_API_TOKEN` (Add new token).

In the PayDo panel, the owner also:

- sets the IPN URL to `https://<site>/api/payments/ipn/paydo`;
- allows USD.

Questions for PayDo:

- Does the account's real settlement schedule match `PAYDO_SETTLE_DAYS`? It defaults to 7 days until PayDo confirms.
- Are dispute and chargeback notifications available? They are not in the public API.
- Can IPNs be signed?
- Are these still the IPN addresses: 52.49.204.201 and 54.229.170.212?
- Does PayDo approve this business model?

### Other external items

- **Payouts.** PayDo's public API only moves money to another PayDo wallet, and needs a libsodium-encrypted payload. A bank or card payout provider still has to be chosen. The adapter shape is ready in `cash.PAYOUTS` (`send` and `lookup`, verified webhooks).
- **Identity checks.** Only the sandbox identity check exists. A KYC vendor (for example Sumsub or Veriff) needs an account and keys.
- **Kinguin.** No API is connected. The owner exports codes as CSV and activates the sold ones by hand. A live integration needs a Kinguin merchant account and their API documentation.
- **Production PostgreSQL.** Set `FINANCE_DATABASE_URL`.
- **Launch checklist.** Real money stays off until Admin → Finance's checklist is complete and the owner switches it on. That includes the deferred legal approval.

## 6. Not finished

- Card or bank payouts: they depend on the payout provider above.
- Live chargeback and dispute events for PayDo. The provider doesn't document them yet.
- An HTTP test of PayDo through a real PayDo sandbox. The adapter is tested against a local stand-in built from PayDo's documentation, and no PayDo test credentials exist.

## 7. What the owner does next

1. Review the draft pull request. Run the preview: the harness starts in sandbox mode and shows a SANDBOX banner.
2. In the preview:
   1. In Admin → Finance, set up two-step codes and pay business money in.
   2. Settle it from the Sandbox panel.
   3. Then, as players, buy Tokens, play a cash match, and withdraw.
3. Create the PayDo credentials and ask PayDo the questions in section 5.
4. Choose a payout provider and a KYC vendor.
5. Decide on the legacy-Token review (`scripts/finance-legacy-review.js`).
6. Only after approval: merge, deploy, and switch real money on.
