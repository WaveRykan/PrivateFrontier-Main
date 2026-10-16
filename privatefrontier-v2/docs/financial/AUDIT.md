# TokenBlox financial audit (backed economy)

Audit of every feature that can change a Token balance or a money record, against the
owner's final financial requirements (October 2026). For each one:

- where the value comes from;
- whether it is backed;
- who owns the claim afterwards;
- what state it ends up in;
- whether a liability is created or ended;
- whether revenue is earned;
- what is still owed;
- whether it can be reversed;
- how duplicates and races are stopped.

"Before" is the state of PRs #48–#56. "Now" is branch `claude/gallant-gates-n4fpqg-fin10-backed`, updated for `fin11-connected` (see CONNECTED_SYSTEM.md).

How to read the terms:

- **Backed** means a Token in the `funded` or `funded_pending` pool, with $1 recorded behind it
  in `player:<id>:token_backing`.
- **Legacy** means the old `promo` pool. Those Tokens have no money behind them.
- **Duplicates and races.** POST requests run one at a time (`security.serialize`).
  Idempotency keys work at two levels:
  - an `idemKey` on ledger and journal entries can be used once;
  - shop orders and withdrawals carry a `requestKey`.

  With PostgreSQL switched on, a chain-head lock also stops two servers writing at the same
  time, and unique indexes enforce the same keys inside the database.

## 1. Where Tokens and money come from

| Feature | Before | Now | Backed? | Liability | Revenue | Reversible | Duplicates and races |
|---|---|---|---|---|---|---|---|
| Starting balance | 100 free Tokens at sign-up (removed in PR #55) | 0 Tokens and $0; a test checks every sign-up path | — | none | none | — | — |
| Token purchase (provider) | funded_pending → funded after 7 days | Usable `funded` at once when business funds cover it with the reserve, otherwise `funded_pending` until settled (`clearingDays` 0). NOWPayments (BTC and USDT ERC-20) is the only payment provider; the PayDo and Plisio adapters were removed. Fee and tax are separate lines. A bonus is given only when business funds can back it. | yes, by the payment | `token_backing` +$1 per Token | no; only the surcharge is revenue | refund or chargeback; the spent part becomes `expense:chargeback_losses` | unique provider event id, transaction id and `idemKey` |
| Paid gift card | backing stayed on the card when it was redeemed | Redemption moves `giftcard:<order>:backing` to the redeemer | yes | gift card liability until redeemed | never; it is not earned | disable or chargeback | one redemption per card (unique) |
| Gift card extra value (owner) | **promo, unbacked** | paid from available business funds (`reserved:giftcard:<id>`), with MFA and a reason | yes | yes | none (it is a cost) | released if the card is disabled | — |
| Staff gift cards | **promo, unbacked** (mint cap only) | the full value × uses is set aside from business funds or the staff budget when the card is made | yes | `reserved:giftcard` | none | disabling or expiry returns what was not used | unique redemption, `idemKey` |
| Owner grants | **promo** (promo grants), or funded from an un-creatable funding source | backed Tokens or Real Money from available business funds, set aside at once; $100 or more waits 24 hours with optional second approval | yes | yes | none (`expense:owner_grants`) | cancel before it runs | grant id, `idemKey` |
| Staff Token adjustments | **promo credits**, capped per day | removed. Staff grant backed Tokens only from a budget the owner funded in advance; the owner can only *remove* legacy Tokens | yes | yes | none | — | same-network guard, daily and monthly caps |
| Token requests | **promo credit on approval** | approval is refused; requests can only be rejected | — | — | — | — | — |
| Tournament prizes | **promo, no cap** | the whole prize is set aside before the tournament is created or edited, paid out of that reserve, and the rest released | yes | `reserved:tournament` | none | cancelling releases it | `idemKey` per player and place |
| Giveaways | **promo** (mint cap) | prize × winners set aside at creation | yes | `reserved:giveaway` | none | cancelling releases it | `idemKey` per winner |
| Referral rewards | **promo, no cap** | paid from business funds when available; otherwise recorded as `unfunded` | yes | yes | none | — | `idemKey` per referral |
| Purchase bonus | **promo** | backed by business funds or skipped (`order.bonusSkipped`) | yes | yes | none | taken back on a refund | `idemKey` |
| Owner capital deposit | did not exist | `kind: capital` order through a verified provider → `equity:owner_capital` | real money | none | none | refund or chargeback | provider event |

## 2. Where Tokens and money go

| Feature | Before | Now | Liability ended? | Revenue | Reversible | Duplicates and races |
|---|---|---|---|---|---|---|
| Shop items, stickers, gifts | debit only; backing never released | `economy.sell`: one order with a request key; delivered in the same step; backed part goes deferred → `revenue:shop` | yes, by the backed part | yes, at delivery | `refundSale` (owner) gives the payment back in the same form, reverses revenue and takes the item back | request key, one order per key (unique in PostgreSQL) |
| VIP | debit only | same as shop, but earned day by day (`revenue:vip`); optional auto-renew from the wallet; 3 failed payments stop renewal | yes | over the period | refund reverses the earned part | request key per renewal period |
| Profile tools, unlink fee | debit only | sale (`revenue:services`) | yes | yes | owner refund | request key |
| Paying with Real Money | not possible | `payWith: cash` moves `cash:available` → deferred → revenue | yes, Real Money owed | yes | refund returns Real Money | request key |
| Direct product purchase (provider) | not possible | `kind: product` order; delivered on capture, no Tokens in between; failed delivery stays unearned and is flagged | deferred until earned | yes | refund or chargeback takes the product back | provider event |
| Tips | **always arrived as promo** (backed value was lost) | `finance.transfer`: backed Tokens and their backing move (legacy is frozen by default); Tokens still clearing cannot be tipped | moved, not ended | none | — | one tip per request key, daily limit, VIP only, payment-hold block, same-network block |
| Token matches | mixed pools; winnings from paid stakes arrived as **promo** | legacy Tokens only (`LEGACY_ONLY`), and only while the owner unfreezes legacy; otherwise every paid match is a cash-prize match | — | the platform fee only destroys legacy Tokens | refunds return the same pools | one settlement (status) |
| Cash-prize matches | Real Money or funded Tokens | unchanged, plus the player picks the wallet (`stakeSource`). $5 + $5 → $9 to the winner on hold, $1 `revenue:match_fees` | stakes move into escrow | fee only | cancel returns each stake in its own form | `idemKey` on lock, settle and refund |
| Withdrawals | min/max/velocity checks | plus a shown quote (provider fee, $0 TokenBlox fee, withholding, payout); payout must match provider, reference, destination, currency and amount; a lower real fee goes back to the player | Real Money paid out | none | a failed payout returns the money once | request key, event id, journal `idemKey` |

## 3. Admin and system operations

| Operation | Before | Now |
|---|---|---|
| Negative balances | `spendPlan` booked shortfalls as **negative promo**; `reversePayout` had no check | debits throw INSUFFICIENT. Owner decision changes take back only what is left and record the rest in `db.finance.receivables` |
| Owner decision changes | could go negative | as above; the overpaid check counts receivables |
| Reserves | `provider:*` (including clearing) against liabilities + chargeback + promo reserve, then × 120% | settled money only, against `ceil(obligations × 120%) + chargeback reserve`. Each obligation is in exactly one class; clearing money is shown but never counted |
| Reserve alerts | none | `cash.reserveWatch` (server tick) logs a critical event and notifies the owner once when reserves become short and once when they recover; `open()` stops new cash commitments |
| Integrity check | pools, seals, journal | plus `backing_mismatch` (backed Tokens ≠ recorded backing) and `legacy_supply_grew` (legacy total may only shrink below the baseline taken at the first start) |
| Ledger and journal consistency | separate | a failed request drops all its changes (`discardUncommitted`, tested). With PostgreSQL on, ledger, journal and records commit in one transaction |
| Payout confirmation | matched the withdrawal id and amount | matches provider, payout reference, destination, currency, amount and state, with a signed, never-seen event |
| Settings | a "Token price" field | fixed at 1 Token = $1; fee, tax and legacy controls; change history shown in Admin → Finance |
| Bot API and Discord | no Token movements (verified) | unchanged |
| Scheduled jobs | `clearDue`, `releaseHolds`, `runDueActions`, `markStale`, payouts | plus `recognizeDue` (VIP revenue), `releaseExpired` (staff gift cards), `renewVips`, `reserveWatch` |

## 4. Not fully solved in code (needs owner decisions or outside parties)

- No payment, payout or KYC provider is connected (no provider approval yet).
- Subscriptions renew from the wallet. Card-based recurring billing needs a provider.
- Taxes: rules only work when the owner enters them after legal advice. No rate is built in.
- Third-party sellers or creators do not exist yet. The `payable:` obligation class is ready.
- Tournament entry-fee pools: tournaments have no entry fees today. Prizes come from business
  funds or a staff budget.
- Sponsor money can be paid in as an owner capital deposit, but there is no separate sponsor
  account.
- Legacy balances stay restricted. Reclassifying any of them needs the review described in the
  migration plan.
