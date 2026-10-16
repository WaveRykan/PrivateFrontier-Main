# TokenBlox financial system: design and plan

Status: **original design document** (kept for its reasoning). The owner has since decided
(October 2026): 1 Token = $1; NOWPayments is the only payment provider (BTC and USDT ERC-20; it replaced Plisio, `NOWPAYMENTS.md`);
Real Money withdrawals are paid by hand by the owner in USDT (ERC-20) or BTC; purchased Tokens
are never withdrawn but can buy gift cards, including cryptocurrency gift cards; cash matches
are 1v1 and 2v2 with a 10% fee; identity checks are not routine. Real-money features are behind
owner switches. Where this document differs, the code and the money terms (`lib/terms.js`) are
current, and the legal, licensing and tax reviews remain open.

The money examples below still use a **hypothetical** rate of **10 Tokens = $1.00**, chosen
only to make the arithmetic easy; the real rate is 1 Token = $1.

Contents

1. Existing systems and their status
2. Missing or incomplete features
3. Financial vulnerabilities and risks
4. Database and ledger architecture
5. Token and Real Money wallets
6. Token origin and cash-prize eligibility rules
7. Payments and gift cards
8. Cash-prize matches: funding, winnings and settlement
9. Withdrawals and payouts
10. Owner grants and staff permissions
11. Admin → Analytics
12. Country restrictions
13. Reserves and reconciliation
14. Anti-fraud and security
15. Legal and payment-provider blockers
16. Roadmap in safe phases
17. Testing and deployment
18. Decisions the owner needs to make

---

## Build status (October 2026)

Phases F2 to F7 are built, each in its own pull request, and all of them are **switched off**. Real money cannot be switched on until every launch condition in Admin → Finance is met, and today none of the outside conditions are: legal approval, a payment provider, a payout provider, KYC, an allowed country, and PostgreSQL. Phase G is still to do and needs the owner decisions in section 18.

| Phase | Module(s) | Tests |
|---|---|---|
| F2 Ledger core | `lib/finance.js`, seal v2 in `lib/security.js` | `npm run test:finance` |
| F3 Owner security | `lib/mfa.js`, `lib/financeAdmin.js`, Admin → Finance | test G, example C |
| F4 Payments | `lib/journal.js`, `lib/payments.js`, paid gift cards | tests C, F, H, I |
| F5 Real Money | `lib/cash.js` | tests A, B, D, E, J |
| F6 Analytics | `lib/analytics.js`, Admin → Analytics | numbers, alerts, CSV |
| F7 Countries and terms | `lib/countries.js`, `lib/terms.js`, Admin → Countries | geolocation, fail closed |

## 1. Existing systems and their status

TokenBlox today is a **play-money** platform. Nobody can pay real money on the website, and
nobody can withdraw real money. The Terms of Service already say this: Tokens "have no
real-world monetary value", and "TokenBlox currently does not offer deposits or withdrawals of
real money".

| System | Where | Status |
|---|---|---|
| Token ledger | `lib/store.js` `appendLedger`, `db.ledger` | **Works.** Append-only list of signed integer amounts in 1/100 Token units. Every entry stores the balance before and after. Amounts must be safe integers no bigger than 10^10. Players must exist. |
| Ledger seal | `lib/security.js` `entrySeal`, `verifyLedger`, ledger head file | **Works.** Each entry carries an HMAC-SHA256 chained to the previous one, using a permanent key from `LEDGER_SECRET` or a key file. The head file catches truncation. The seal covers: id, userId, amount, type, matchId, tournamentId, createdAt. |
| Integrity checker | `security.integrityCheck` | **Works.** Checks seals, negative balances, entries that don't match their balance-before, and sudden gains. It can pause Token actions. |
| Accept ledger (reseal) | `/admin/security/reseal` | Owner types ACCEPT, and every entry is sealed again. **This would be dangerous with real money** (section 3). |
| Storage | `data/db.json`, `writeDbFile` | **Works for one server.** The whole file is written to a temp file, fsync'd and renamed, so a crash leaves either the old file or the new one. POSTs run one at a time inside one process. Only one server instance is supported. |
| Balance | `userBalance` (sum of the player's entries) and `userLockedBalance` | One single Token balance. **There is no record of where Tokens came from.** |
| Starting balance | `server.js` new sign-in | Every new account gets `startingTestBalanceCents` (default **100 Tokens**) for free, as `test_credit`. |
| Token requests | `/wallet` request → `/admin/token-requests` | A player asks for Tokens and staff approve (`test_purchase_credit`). **No payment is involved.** |
| Staff adjustments | `/admin/users/:id/tokens` (`admin_adjustment`) | Staff with the `tokens` permission can add or remove Tokens with a reason. A daily limit applies (`staffDailyMintCents`, default 5,000 Tokens per 24 h), and crediting an account on the same network is blocked. **The owner has no limit.** |
| Gift cards | `lib/giftcards.js` | Admin-made codes like `TB-XXXX-XXXX-XXXX` (60 random bits). A card can be used up to 10,000 times. Wrong guesses are limited to 5 per 15 minutes. Redemption is one ledger entry. A card's creator can't redeem it. **Nothing links a card to a payment.** |
| Matches | `lib/v9.js` | Entry is locked by `match_lock`. `settle` pays the pool minus a 10 % fee, split by what each winner put in. `refund` returns exactly what is held. Both are guarded by the match status, so they run once. The owner can change a decision afterwards (`decision_reversal`). |
| Tournaments | `lib/tournaments.js` | Entry is free. **Prizes (`tournament_prize`) are created from nothing.** |
| Giveaways, referrals | `lib/giveaways.js`, `qualifyReferrals` | **Prizes are created from nothing.** The referral reward is 0 by default. |
| Shop, VIP, tools, stickers, gifts | `lib/shop.js` | Spending checks the balance first. |
| Tips | `lib/shop.js` `tip` | Moves Tokens from one player to another. VIP only, with a daily limit. |
| Roles and permissions | `lib/roles.js` | Owner > Mod > Admin, with permission keys. There are no finance-only permissions. |
| Sign-in | Discord OAuth only | **No MFA.** Anyone holding the owner's Discord session holds the owner's powers. |
| Security dashboard | Admin → Security | Events, IP blocks, backups, integrity checks, staff mint limit. |
| Discord bot | `/api/bot/*` | **Reads only.** The bot never moves money. |
| Real money, payments, withdrawals, KYC, country rules, analytics | — | **Do not exist.** |

The good news: since no real money has ever been involved, the new system can treat every
existing Token as **promotional (unfunded)** without changing a single balance or ledger entry.

## 2. Missing or incomplete features

1. **Where Tokens came from.** Every Token needs a funding class (section 6). Today there is one undifferentiated number.
2. **A Real Money wallet**, separate from Tokens and kept in US cents, with these sub-balances: available, locked, on hold, pending withdrawal, withdrawn, under review.
3. **Double-entry accounting** for real money, so every dollar has a source and a destination (section 4).
4. **Payments:** orders, a provider adapter, verified webhooks, the payment states (authorized, captured, settled, refunded, disputed, charged back) and idempotent crediting.
5. **Gift cards linked to a paid order,** with value caps and a logged owner override.
6. **Cash-prize matches:** a separate match type with a funded stake check, USD escrow, and settlement and refunds that keep the funding class.
7. **Withdrawals:** a state machine, limits ($20 to $100 per request, plus velocity limits), payout reconciliation, and holds.
8. **Reserves:** verified assets compared against liabilities, with an automatic pause when there's a shortfall.
9. **Owner MFA, re-authentication and delayed high-value actions.**
10. **Finance permissions** kept apart from moderation, and promotional budgets for staff.
11. **Admin → Analytics** and financial alerts.
12. **Country restrictions** per feature.
13. **Payment terms,** with versioned acceptance records.
14. **KYC, sanctions screening and age verification,** through an outside provider.
15. **Attack tests A to J** (section 17).

## 3. Financial vulnerabilities and risks

These are rated for the moment real money is switched on. Today they only affect play money.

| # | Risk | Severity once real money exists | Fix |
|---|---|---|---|
| V1 | One balance with no funding class. Free Tokens can be staked and won. | **Critical.** This is exactly the "free Tokens become free money" problem. | Funding classes (section 6). Cash matches accept only funded stakes. |
| V2 | Free 100-Token starting credit for every account, plus unlimited owner adjustments | Critical with V1 | Both become **promotional**. The owner's power to create *funded* value is removed completely. |
| V3 | Tournament, giveaway and referral prizes are created from nothing | Critical with V1 | Paid as promotional. Funded prizes must come from a funded reserve. |
| V4 | Tips move value between accounts | High: a path for alt accounts and laundering | Tips arrive as **promotional** and never carry funded or cash value. |
| V5 | The seal doesn't cover `note`, `actorUserId` or any new field | High: a funding class stored outside the seal could be edited without detection | **Seal v2** for new entries, covering the funding class, currency and every reference. Old entries keep seal v1 and are never rewritten. |
| V6 | "Accept ledger" (reseal) re-blesses any edited file | **Critical:** a stolen owner session could edit balances and re-bless them | Reseal is refused once any real-money journal entry exists. Before then it needs owner MFA, keeps the old seals as a checkpoint, and pauses real money until reconciliation. |
| V7 | No MFA. Discord session = owner. | Critical | TOTP MFA, a 10-minute re-auth window for financial actions, and a delay plus notification for high-value actions. |
| V8 | An owner decision change can take back a prize the winner already spent, so a balance can go negative | High (clawback of cash, disputes) | For cash matches, reversals never push a balance negative. The shortfall becomes "exposure" under review, and the winnings are held until the dispute window closes. |
| V9 | Single process, JSON file. Serialization only works on one instance. | High at scale | Real-money launch gate: move to PostgreSQL with SERIALIZABLE transactions and unique constraints (section 4). Until then, run one instance. |
| V10 | Restoring a backup could "forget" a payout | Critical | Payouts are reconciled against the provider, which is the source of truth for whether money left. After a restore, real money stays paused until reconciliation passes. |
| V11 | Gift cards can be made with any value, with no payment behind them, and used up to 10,000 times | High | Paid cards: single use, value fixed by the order. Promotional cards: promotional Tokens only. |
| V12 | Token requests "approved" by staff (`test_purchase_credit`) | Medium | These stay promotional. Real purchases only come through verified provider payments. |
| V13 | Fee rounding uses `Math.round` | Low | Integer minor units with a rule for the remainder (already done for prizes). Cash stakes must convert exactly. |
| V14 | `userBalance` re-adds the whole ledger every time | Low now, slow later | Cached balances per pool, checked against the ledger by the integrity checker. |

## 4. Database and ledger architecture

### Principles

- **Integers only.** Tokens in 1/100 units (as today) and USD in cents. No floats anywhere in calculations.
- **Append-only, sealed, double-entry for real money.** Corrections are new, linked reversal entries. Nothing is overwritten.
- **One source of truth:** `lib/finance/` is the only code allowed to move value. Routes call it and never write ledger entries themselves.
- **Idempotency:** every money-moving call carries a key (for example `match:<id>:settle`, `payment:<provider>:<txn>`, `withdrawal:<id>:reserve`). A key that was already used returns the original result and writes nothing.
- **State machines** for payments, withdrawals and cash matches. Only listed transitions are allowed, and each one is recorded.

### Two connected books

1. **Token ledger (existing `db.ledger`, kept).** It keeps working exactly as today, so every page, test and integrity check keeps working. New entries get:
   - `pool`: `promo`, `funded_pending` or `funded`. Old entries without a pool are read as `promo`.
   - `sealV: 2`: a seal over every field, including pool, note, actor, all references and the idempotency key.

   Old entries keep seal v1 and are never touched. **The ledger key is not changed.**
2. **Finance journal (new `db.finance.journal`, double-entry, USD and Tokens).** Each journal entry has two or more postings, and the postings add up to zero for each currency. It records:
   - payments in;
   - funded-Token backing;
   - cash escrow;
   - fees;
   - prizes;
   - holds;
   - withdrawals;
   - refunds and chargebacks;
   - reserve movements.

   It has its own seal chain and head file, signed with the same permanent key under a separate prefix. It needs no new key.

Main accounts in the journal:

| Account | Meaning |
|---|---|
| `provider:<name>:clearing` | Money the provider has captured but not yet settled to us (asset) |
| `bank:operating` | Settled money, confirmed by reconciliation imports (asset) |
| `player:<id>:funded_backing` | The USD behind a player's funded Tokens (liability) |
| `player:<id>:cash:available` / `:hold` / `:withdrawal` | The player's Real Money (liability) |
| `match:<id>:escrow` | Cash stakes locked in a match (liability) |
| `payout:in_flight` | Sent to the provider, not yet confirmed (liability) |
| `revenue:match_fees`, `revenue:token_spend` | What TokenBlox earned |
| `expense:provider_fees`, `expense:chargebacks` | Costs |
| `reserve:promo_funding` | Business money set aside to fund promotions (equity, earmarked) |
| `risk:chargeback_reserve` | Money held against possible reversals (earmarked) |

### Records next to the journal

`db.finance` also holds:
- `orders`: purchases, with a state machine;
- `payments`: provider events, deduplicated by `(provider, event id)` and `(provider, transaction id)`;
- `withdrawals`: with a state machine;
- `payoutDestinations`: verified, with a cooldown after any change;
- `grants`: owner and staff grants;
- `pendingActions`: delayed high-value actions;
- `reconciliations`;
- `holds`;
- `riskFlags`;
- `termsAcceptances`;
- `settings`.

### Storage and the launch gate

The JSON file is safe for **one** server process: each request is written all or nothing by
rename, and POSTs run one at a time. That is fine for play money and for building and testing
everything here. **Before real money goes live**, the recommendation is to move the finance
records and both ledgers to **PostgreSQL**:
- one database transaction per operation, at SERIALIZABLE isolation;
- unique constraints on idempotency keys, provider transaction ids and gift card codes;
- `CHECK (amount <> 0)` and non-negative pool constraints;
- a single writer for payouts.

The `lib/finance` interface is designed so this move only changes the storage layer. The move
itself is a separate, reviewed migration that keeps all history and the existing seals.

## 5. Token and Real Money wallets

### TOKENS (virtual, never withdrawable)

| Line | Meaning |
|---|---|
| Total Tokens | All three pools |
| Promotional | Free, gifted, prizes from free events, staff and owner grants, all old balances |
| Purchased (clearing) | Paid, but the payment hasn't cleared yet (usable in the shop and in Token matches) |
| Purchased (funded) | Paid and cleared (also usable as a cash-match stake) |
| Locked | In unfinished matches |

The page always says: *"Tokens can't be withdrawn or exchanged for money."*

### REAL MONEY (USD)

| Line | Meaning |
|---|---|
| Available to withdraw | Winnings past every hold |
| Locked in matches | Cash stakes in unfinished cash matches |
| On hold | Security or chargeback hold, with the reason and when it ends |
| Pending withdrawal | Reserved for a withdrawal that is being processed |
| Total withdrawn | Completed payouts |
| Under review | Disputes and investigations |

Each dollar is in exactly one of these lines (they are separate journal accounts), so nothing
is counted twice.

**Example 1, the owner's example.** A player buys 100 Tokens for $10. After the payment clears:

| | |
|---|---|
| Tokens | 100 (Purchased, funded) |
| Real Money | $0 |
| Withdrawable | $0 |

The $10 is in `player:funded_backing` as a liability. It is not profit. The player can't
withdraw it.

**Example 2.** The same player stakes $5 of funded Tokens (50 Tokens) in a cash match and wins
$9:

| | |
|---|---|
| Tokens | 50 (Purchased, funded) |
| Real Money | $9.00, all available |
| Withdrawable now | $0, because the minimum is $20 ("$11 more to reach the $20 minimum") |

## 6. Token origin and cash-prize eligibility rules

| Source | Pool | Cash-match stake? |
|---|---|---|
| All Tokens that exist today | promo | No |
| Starting credit, Token requests, staff and owner Token grants | promo | No |
| Giveaways, tournament prizes, referral rewards | promo (unless paid from a funded reserve) | No |
| Token-match winnings (the part won from opponents) | promo | No |
| Tips received | promo | No |
| Extra gift card value beyond what was paid | promo | No |
| Purchase, captured but not cleared | funded_pending | No |
| Purchase, settled and past the clearing window | funded | **Yes** |
| Paid gift card redeemed | funded_pending, then funded with its order | Yes, once cleared |
| Funded promotion (owner, from `reserve:promo_funding`, with MFA) | funded | Yes |
| Refund of a match entry | **the same pools that were locked** | The same as before |

### The rules

1. **Spending order** for non-cash uses (shop, VIP, Token matches, tips): promo first, then funded_pending, then funded. This protects the player's funded Tokens.
2. **Cash-match stakes** come only from Real Money available or funded Tokens. Promo and funded_pending are never accepted, even when "allowed" by mistake: the check is in `lib/finance`, not in the page.
3. **Token-match prizes:** a winner gets their own stake back in its original pools. What they win from opponents (after the fee) arrives as promo. The funded Tokens that losers spent count as `revenue:token_spend`. That is the moment the purchase money becomes earned income.
4. **Tips** take Tokens in the spending order and arrive as promo. Funded value can never be passed to another account.
5. **No pool ever moves upward** (promo → funded, or funded → cash) except through a sealed journal entry backed by verified money: a cleared payment, a funded reserve, or a cash-match settlement.
6. **The rate is fixed** once the first funded Token exists, so every funded Token keeps the same backing. Changing it later needs a reviewed migration.

### The owner's examples A, B and C

- **A. 1,000 free Tokens** gives 1,000 promo, 0 funded and $0. A cash match is refused: "Promotional Tokens can't be used in cash-prize matches." Token matches still work.
- **B. 500 free + 20 purchased** gives a cash-stake capacity of 20 Tokens ($2 at the example rate), never 520.
- **C. Cashable promotional Tokens** go through Owner → Funded promotion. The owner needs:
  - MFA within the last 30 minutes (owner decision, October 2026);
  - a funding reference;
  - enough money in `reserve:promo_funding`, which can only be filled from **verified** money (a provider payment or a reconciled bank import), never by typing a number;
  - to stay within the promotion's liability limit;
  - for big amounts, a 24-hour delay.

  If the reserve is short, the grant is refused.

## 7. Payments and gift cards

### Direct purchase

1. The player picks a package. The server builds an **order**: package id, Token amount, exact price in cents, currency, fees and terms version. The client never sends a price.
2. The player accepts the payment terms (recorded) and is sent to the provider's hosted checkout. TokenBlox never sees card numbers.
3. The provider sends a webhook. TokenBlox checks:
   - the signature;
   - the time window;
   - that the event id hasn't been seen before;
   - the amount, currency and order id, against the order.

   Then the server **asks the provider's API** for the payment's status. The browser's "success" page only shows "waiting for confirmation".
4. On **captured**: Tokens are credited exactly once (idempotency key `payment:<provider>:<txn>`) as funded_pending.
5. On **settled**, plus the clearing window (owner setting, for example 7 days, longer for risky accounts): funded_pending becomes funded. The journal records clearing → bank and backing.
6. **Refund, dispute or chargeback:** recorded as a new event. The order's own Tokens are removed first, then the player's final (funded) Tokens. Tokens of another purchase that is still clearing are never taken, because that payment can itself still be reversed (owner decision, October 2026). Anything still missing becomes recorded **exposure**: the account is put on hold, and withdrawals are held. When a purchase that was clearing clears, what is owed is taken from its Tokens (oldest exposure first) and the hold lifts once nothing is owed; the owner can also recover from final Tokens by hand. Balances are never silently changed.
7. **Card testing:** rate limits per account, IP network and card fingerprint (from the provider); provider risk tools such as Radar; and a cap on failed attempts.

### Gift cards

- **Paid card:** an order for a gift card; after capture, one code (128 random bits, shown once, stored as a SHA-256 hash). Single use. The value comes from the order. Redeeming it gives funded_pending, following the order's clearing.
- **Promotional card:** made by staff with the gift card permission inside their budget. Always promo.
- **Value cap:** issuing more Tokens than the paid order covers is blocked. The owner override needs:
  - the checkbox "I understand that I am issuing additional Token value beyond the original purchase amount";
  - MFA;
  - a reason;
  - the original value and the requested extra;
  - a timestamp, kept permanently.

  The **extra is always promo**. Making it cashable needs a funded promotion (section 6, C). Staff can never exceed the paid value.
- **Existing cards** keep working and stay promo.
- **Code guessing:** keeps the existing 5-per-15-minute limit and adds a per-IP-network limit. 128-bit codes can't be guessed.

## 8. Cash-prize matches: funding, winnings and settlement

A cash match is a separate match type with `prizeCurrency: 'USD'`. All current matches stay
Token matches and work exactly as before.

| Step | What happens |
|---|---|
| 1. Before joining | The server checks: real money is switched on; the player's country allows cash matches; terms are accepted; KYC level; no holds or restrictions; there is enough stake capacity (cash available plus funded Tokens); the whole advertised prize is covered by the two stakes (a pool is only ever the stakes, so it is always backed); and the reserve health check passes. |
| 2. Lock | One journal entry per player moves the stake into `match:<id>:escrow`. The idempotency key is `match:<id>:lock:<user>`. Cash comes first, then funded Tokens converted at the fixed rate. The source mix is saved so refunds can be exact. |
| 3. Result | The existing confirmation, dispute and auto-win rules apply. Fraud checks (section 14) can hold the prize. |
| 4. Settle | Exactly once (state machine plus key `match:<id>:settle`). The escrow is split into the fee (`revenue:match_fees`) and the prize to the winner's `cash:available`, or to `cash:hold` when the match is flagged or the winner is new. |
| 5. Cancel or refund | Each player gets back exactly the mix they put in: cash to cash, funded Tokens back to funded. Key `match:<id>:refund`. |
| 6. Reusing winnings | Staking moves cash from available to escrow in one entry, so the same dollar can never be both withdrawable and staked. |

**Example.** A and B each stake $5. The escrow holds $10. With a 10 % fee: $1 goes to
`revenue:match_fees` and $9 to the winner. No new money appears. The $9 is backed by the $10 the
two players paid in earlier, which still sits in TokenBlox's settled funds.

Cash matches can't be decided by an owner decision change after settlement without the dispute
flow. Any reversal that can't be recovered becomes recorded exposure, never a negative balance.

## 9. Withdrawals and payouts

1. The page shows **available** Real Money only.
2. The amount must be between the minimum and maximum ($20 and $100, owner settings) and within the velocity limits:
   - per 24 hours;
   - per day, week and month in dollars;
   - number of pending requests;
   - waiting period for new accounts;
   - cooldown after a payout destination changes.
3. Checks: KYC level, age, country, sanctions screen, holds, risk score, terms, and the reserve health check.
4. **Reserve:** one journal entry moves the money from `cash:available` to `cash:withdrawal`, with idempotency key `withdrawal:<id>:reserve`. Two identical requests at once: one succeeds and the other finds the money already reserved.
5. Review: automatic below the owner's thresholds, otherwise a staff member with the `finance_withdrawal_review` permission. Review can approve or reject. **It can never mark a payout as paid.**
6. Payout: sent through the provider's payout API with a provider idempotency key equal to the withdrawal id, then moved to `payout:in_flight`.
7. **Completed** only when a verified provider webhook or API status says so. Failed or rejected: the money goes back to available exactly once. **Unknown** (timeout or crash): the payout is never re-sent. A reconciliation job asks the provider by the idempotency key.

| From | To |
|---|---|
| requested | pending verification, pending review, approved, rejected, canceled, on hold |
| approved | processing |
| processing | completed, failed, unknown |
| unknown | completed or failed (by reconciliation only) |

**Payout destinations** (PayPal email, bank and so on) are verified by the provider. A change
needs MFA or email confirmation and starts a cooldown before any payout (10 minutes since October 2026, owner decision).

## 10. Owner grants and staff permissions

| Permission | Who | Can |
|---|---|---|
| `finance_view` | Owner, optionally trusted staff | See Analytics (balances masked unless `view_balances`) |
| `finance_promo_grant` | Staff, off by default | Give promo Tokens within a daily and monthly budget set by the owner |
| `finance_withdrawal_review` | Staff, off by default | Approve or reject withdrawals in review. Can't complete payouts. |
| `finance_risk` | Staff, off by default | Place or lift risk holds (lifting big holds needs the owner) |
| Owner only | Owner with MFA | Financial settings, funded promotions, cash grants, gift card overrides, reserve deposits from verified sources, country rules, the emergency pause |

- **Token grant (default):** promo, with a reason and audit record. Staff use their budget.
- **Real Money grant:** owner only, MFA, a verified funding reference, enough reserve, and a delay plus notification above a threshold. Without verified funding, it is refused.
- **What no staff can ever do:** create cash or funded value, change pools, edit reserves, mark payouts paid, delete history, or bypass payment checks. Even a stolen moderator account can't create withdrawable money, because the code path doesn't exist for them.
- **High-value owner actions:** a 24-hour delay with a Discord DM, cancellable. If a second owner-level approver ever exists, a second approval can replace the delay.

## 11. Admin → Analytics

Everything is computed from the two books and the provider records. Nothing is typed in by hand.

- **Ranges:** today, yesterday, 7 days, 30 days, custom, monthly, yearly, all time. Times are stored in UTC and shown in the viewer's local time.
- **Financial overview:**
  - gross payments, settled proceeds and provider fees;
  - Tokens purchased, gift-card Tokens redeemed, promotional Tokens issued, and funded versus unfunded Tokens outstanding;
  - Real Money winnings awarded and match fees;
  - completed and pending payouts;
  - refunds, chargebacks and exposure;
  - player liabilities and reserves;
  - expenses (recorded from verified sources);
  - **available profit = settled assets − liabilities − earmarked reserves − expenses**;
  - reconciliation differences, suspicious transactions, and failed payments and payouts.

  Customer money is never shown as profit.
- **Player view:** every figure the owner asked for, plus the origin of every credit and links to matches, orders and cards.
- **Staff audit:** who, their role, the target, amount, pool, reason, time, funding source, override used, MFA or delay used, and the outcome. It can be searched and filtered, with CSV export.
- **Charts:** earnings, purchases, payouts, Tokens issued, active players and fees (inline SVG, no third-party scripts).
- **Alerts:**
  - low reserves;
  - unfunded liabilities;
  - large or unusual grants;
  - integrity failures;
  - duplicate-key attempts;
  - withdrawal spikes;
  - big promo distributions;
  - repeated chargebacks;
  - suspicious match pairs.

## 12. Country restrictions

- **Country list:** all ISO 3166-1 alpha-2 countries, searchable, with bulk select.
- **Features per country:**
  - website;
  - registration;
  - Token purchases;
  - gift card purchases;
  - gift card redemption;
  - cash matches;
  - withdrawals;
  - tournaments;
  - tips.
- **Editing:** owner only, MFA, audited.
- **Where the country comes from:**
  - Cloudflare's `CF-IPCountry`, trusted **only** when the existing edge secret check passes;
  - the residency the player declares;
  - the KYC country once KYC exists.

  Client values are never trusted.
- **Unknown country, Tor (`T1`) or `XX`:** the website stays reachable (owner setting), but **every money feature is blocked** (fail closed).
- **Mismatch** (the IP country is not the residency country, or the country changes often): money features are blocked and a risk flag is raised. VPN detection is a signal, never proof.
- **Blocking a country never takes money away.** Existing balances stay. Withdrawals stay possible where the law requires, and refunds stay available. Messages say what is blocked and why.
- **Default:** cash features are blocked in every country until the owner allows them after legal review.

## 13. Reserves and reconciliation

| | Includes |
|---|---|
| **Verified assets** | Provider clearing plus bank operating, only from provider events and reconciled bank or provider statements (import with file hash and staff, owner MFA) |
| **Liabilities** | Funded Token backing, cash available, cash on hold, cash withdrawal pending, match escrow, payouts in flight, refunds owed |
| **Earmarked** | Chargeback risk reserve (owner percent of uncleared and recent volume), promo funding reserve |
| **Coverage** | Verified assets ÷ (liabilities + earmarked). The owner sets a minimum, for example 110 %. |

- **Below the minimum:** new cash matches, funded promotions and automatic payouts pause by themselves, and the owner gets an alert. Existing obligations and records are untouched. Refunds keep working.
- **Daily reconciliation:** provider balance against the journal, payments against orders, and payouts against withdrawals. Differences are listed and real money is paused until they are explained.
- **Emergency pause:** one owner switch with MFA that stops new cash activity. It never deletes or changes anything.
- **Checked against real balances (October 2026, `lib/holdings.js`):** every 10 minutes the server reads the USDT and BTC payout wallets, the wallets NOWPayments forwards purchases to (`NOWPAYMENTS_USDT_ADDRESS`, `NOWPAYMENTS_BTC_ADDRESS`) and any watch-only addresses in `RESERVE_USDT_ADDRESSES` / `RESERVE_BTC_ADDRESSES` (only sources that are configured; nothing is read in the sandbox). NOWPayments payments credited but not settled yet and amounts owed back to payers are left out. Admin → Finance shows *verified*, *short* or *unverified* (nothing set up, a failed source or a reading older than 30 minutes). A reading can only lower the money counted as available, never raise it above the books. A verified shortfall stops new obligations (funding, instant Tokens, new cash entries) and alerts the owner; it never stops withdrawals. Unverified readings are shown as unverified and never counted.
- **Wind-down (October 2026):** one owner switch (two-step code, reason, audited) for closing TokenBlox. It stops Token purchases, all new matches (cash, Token and free), tournament registration, shop/VIP, tips, Token requests, grants, staff budgets, gift card creation, giveaways and new prize funding. Matches already running finish, settle and refund; unpaid prizes, owner balance adjustments, refunds, crypto returns, appeals, gift card redemption and the gift store keep working. Withdrawals and payouts stay open and close only on the emergency pause or a critical integrity problem. There is no automatic refund-all.
- **Per-player claims (October 2026):** Admin → Finance → Reconciliation and the `claims` CSV in Admin → Analytics split every obligation into player claims and business earmarks; the difference must be $0. The integrity check also compares match escrow with cash stakes, payouts in flight with processing withdrawals and Real Money on hold with open holds (high alerts, never a freeze).

### Safeguarding

Holding players' money for later withdrawal may make TokenBlox a stored-value or
payment-service business (in Israel, possibly under the Payment Services Law, 2023, and the
Supervision of Financial Services laws). The usual answer is to let a **licensed payment
institution or EMI** hold player funds in a **segregated or safeguarded account** (a "for
benefit of" or client-money account), so the money is legally separate from business money.
This must be confirmed by a lawyer (section 15).

## 14. Anti-fraud and security

- **Match fraud signals:**
  - the same two accounts playing many cash matches;
  - one-way value flow, where A keeps losing to B ("chip dumping");
  - fast losses right after a purchase;
  - win-rate jumps;
  - shared device or network clusters (a signal only, never proof);
  - new accounts cashing out quickly;
  - coordinated withdrawals;
  - result reports that don't match.

  These raise a risk score. The response is a hold plus a review. **Nothing is ever confiscated automatically.**
- **Buy, lose to an alt, withdraw, charge back:**
  - the clearing window means purchased Tokens can't be staked for cash until the payment clears;
  - the winner's prize goes to hold when the opponent's stake is less than N days old;
  - chargeback history raises holds on everyone connected to that account.
- **Sessions:**
  - owner and finance sessions are tied to MFA;
  - re-auth every 30 minutes for money actions;
  - a session is dropped if its IP network changes during a financial action;
  - all of this sits on top of the existing CSRF checks, one-at-a-time POSTs and rate limits.
- **Server authority:** amounts, pools, fees, rates and limits are calculated on the server only, and every client value is checked again.
- **Tamper evidence:** seal v2 on both books, the head file, the integrity checker, daily signed backups, and no reseal once real money exists.
- **Incidents:** pause, keep the evidence (backups plus provider exports), reconcile, publish linked corrections, and notify the affected players.
- **No test result proves the system is secure.** An independent security review and a penetration test are required before launch (section 17).

## 15. Legal and payment-provider blockers

**Real money must stay off until all of these are resolved in writing.** This is not legal
advice. Each item needs a qualified lawyer.

| Area | Question | Why it blocks |
|---|---|---|
| Israel | Under the Penal Law (sections 224 to 235), is a paid-entry match for a money prize a forbidden game (where the result depends more on chance than skill), and how do the courts treat online skill games? Which licences would the operator need? | The operator may be committing an offence |
| Other countries | Paid skill contests are legal in some places and banned or licensed in others. For example, several US states are commonly said to restrict them. | Decides which countries can be allowed (section 12) |
| Roblox Terms | Roblox's Terms and Community Standards restrict real-money gambling and trading tied to Roblox experiences. Playing Roblox matches for cash may break them. | Player accounts and the brand at risk |
| Discord policies | Gambling or real-money contest promotion on Discord | The server and bot at risk |
| Payment providers | PayPal, Stripe, card networks and crypto processors generally need **written pre-approval** for games of skill with cash prizes, and many refuse. Payouts (PayPal Payouts, Stripe Connect) need their own approval and recipient KYC. | Without approval, accounts get frozen and funds held |
| Stored value / payments | Holding player balances may need a payment-service licence, or a licensed partner to safeguard the funds | Section 13 |
| KYC and AML | Israel's Prohibition on Money Laundering Law, 2000; identity checks; reporting duties | Required before withdrawals |
| Sanctions | UN, EU, US (OFAC) and Israeli lists | Required before any payment or payout |
| Age | 18+ or the local age of majority; how it is verified | Required |
| Tax | Reporting of prizes and payouts (for example US information returns), VAT on Token sales, the business's own accounting | Required |
| Consumer law | Refund and withdrawal rights for digital purchases (for example Israel's Consumer Protection Law, EU rules) | The Terms can't take these away |
| Privacy | Israel's Privacy Protection Law, GDPR for EU players, KYC data storage | Required |

Calling Tokens "virtual" or making them non-withdrawable **doesn't remove** any of these duties
once cash prizes exist.

## 16. Roadmap in safe phases

Each phase is its own pull request. Each one keeps every existing feature and balance, passes
`npm run verify`, and leaves real money **off**.

| Phase | PR | Contents | Real-money impact |
|---|---|---|---|
| F1 | This design | This document | None |
| F2 | Ledger core | `lib/finance`: pools, seal v2, idempotency, spending order, pool-aware match lock, refund and prize, tips as promo, invariant checks, reseal guard, wallet breakdown | None. Every visible balance stays the same. |
| F3 | Owner security | TOTP MFA, re-auth window, finance permissions, staff promo budgets, owner grants (promo, and funded only with verified funding, so refused today), delayed actions, Financial Settings page with the master switch **off** | None |
| F4 | Payments | Orders, provider adapter interface, verified webhooks (a test provider in tests only), payment state machine, clearing window, paid gift cards with the value cap and override, chargeback exposure | Off: no provider configured |
| F5 | Cash and withdrawals | Cash-match type, USD escrow, settle and refund, Real Money wallet, withdrawal state machine and limits, payout reconciliation, reserves and circuit breaker, risk signals and holds | Off: master switch, no provider, all countries blocked |
| F6 | Analytics | Overview, player finance, staff audit, ranges, charts, alerts, CSV | Read-only |
| F7 | Countries and terms | Country rules, trusted geolocation, residency, versioned payment terms and acceptance | Off for money features |
| G | Before launch (needs approvals) | PostgreSQL migration, real provider adapter after written approval, KYC and sanctions provider, lawyer-approved terms, independent security review and penetration test, staged launch with low limits | Owner decision |

## 17. Testing and deployment

- **The owner's tests A to J** become automated tests in `scripts/finance-smoke.js`:
  - free Tokens can't stake cash;
  - 1,000,000 promo Tokens through alt accounts creates no cash and raises flags;
  - purchased Tokens can't be withdrawn;
  - one funded settlement happens exactly once;
  - two simultaneous withdrawals give one reservation;
  - a double gift card redemption gives one success;
  - staff can't make a $100,000 cash grant;
  - the $5 card plus a $100 issue: blocked or promo only;
  - a chargeback after play: exposure, holds, ledger intact;
  - a crash during payout: unknown, then reconciled, never paid twice.
- **Also tested:**
  - negative balance attacks;
  - concurrent settlements;
  - forged and replayed webhooks;
  - fake results;
  - mixed pools;
  - country bypass;
  - destination changes;
  - permission escalation;
  - reconciliation failures;
  - backup restore.
- **Property checks after every test:** the sum of postings is zero per currency; no pool is negative; balances can be rebuilt from the books; seals verify.
- **Deployment:** each phase is merged only with owner approval. Real money is switched on only in phase G, country by country, with low limits first, daily reconciliation, and a rollback plan (the pause switch, no data changes).

## 18a. Owner decisions (recorded October 2026)

| Topic | Decision | Where it is enforced |
|---|---|---|
| Token price | **1 Token = $1** (`tokensPerUsd = 1`) | `financeAdmin.DEFAULTS`; locks once paid Tokens exist |
| Existing Tokens | Promotional, non-withdrawable, until a review of payment records says otherwise | entries without a pool are promo; review with `scripts/finance-legacy-review.js <backup>` (read-only) |
| Starting balance | **0 Tokens and $0** for every new account; no registration, Discord, Bloxlink or referral bonus | `server.js` (no credit at sign-up or owner seed), `normalizeDb` forces `startingTestBalanceCents = 0`; the referral reward (default 0) is owner-only |
| Clearing and holds | Purchases clear after **at least 7 days**; new winnings hold **at least 3 days**; suspicious winnings until a review | floors in `financeAdmin.settings` |
| Fees | Cash-match fee 10%; Token-match fees unchanged; ~~TokenBlox withdrawal fee 0%~~ **replaced by $2 + 5% (see 18d)**; fees shown before confirming | `cashFeePercent`, `withdrawFeeFixedCents`, `withdrawFeePercent` |
| Withdrawals | $20 minimum and $100 maximum per request; 1 request per 24 h; $100 a day, $300 a week, $1,000 a month; 1 pending; no new-account wait and a 10-minute pause after a payout address change (owner decision, October 2026) | `financeAdmin.DEFAULTS`, floors, `cash.withdrawalProblem` |
| Reserves | **120%** minimum coverage plus a 10% chargeback reserve | `reserveMinPercent` (floor 120), `chargebackReservePercent` |
| Manual payouts | **Disabled**: there is no code path that marks a payout paid without a verified provider confirmation | `cash.applyPayoutResult` (provider sources only) |
| Database | PostgreSQL before any real money | `lib/financeStore.js` (phase G1) |
| Countries | **Zero** countries for real money | `countries.js` defaults |
| Grants | $100 or more waits **at least 24 hours**; MFA; verified funding; optional independent approver (none chosen yet) | `financeAdmin.grant`, `setSecondApprovers`, `decidePending` |
| Lawyer | Not appointed; every `[LAWYER]` item is pending | `terms.lawyerItems()`; the launch checklist needs a recorded legal approval |

## 18d. Pricing, withdrawal fee and launch changes (owner, October 2026)

These replace the earlier decisions where they differ. Earlier sections are kept as the design history.

| Area | Decision | Where |
|---|---|---|
| Token value | 1 Token = $1 of redeemable value (unchanged) | `finance.backingOf` |
| Packages | At least 5 Tokens; no package below its Tokens' value; prices only by the owner (October 2026: 5 for **$5.99**, 10 for **$12.99**, 20 for **$23.99**, 50 for **$56.99**, 100 for **$110.99**) | `payments.validatePackage`, `forSale` |
| Booking a sale | $1 per Token is backing owed to the player (never profit); the rest is `revenue:token_markup`, shown to buyers as the package fee | `payments.backingCents`, `markupCents`, `packageFeeCents` |
| Withdrawals | Minimum $20 (floor); fee **$2 + 5%** of the amount, rounded half up ($20 → $3 fee, $17 paid); shown live before confirming; the server refuses a payout that differs from what the player confirmed | `economy.withdrawalQuote`, `/wallet/withdraw` (`quotedPayoutCents`) |
| Payout provider cost | Paid by TokenBlox from the fee (`expense:provider_fees`); a payout that costs more than its fee alerts the owner | `cash.applyPayoutResult` (`feeModel: 'platform_v1'`) |
| Identity checks | **No KYC** for withdrawals. Kept: risk review, payment holds (re-checked when a payout starts), limits, payout-address pause, country blocks, terms | `cash.withdrawalProblem` |
| Match fee | 10% of the prize pool (unchanged: $10 + $10 → $18 winner, $2 TokenBlox) | `cashFeePercent` |
| Launch checklist | Removed: lawyer approval, written provider approval, "identity and sanctions checks are connected". Kept: Token price, reserves, live payment provider, connected payout provider, cash country, PostgreSQL, two-step codes | `financeAdmin.launchChecklist`, `tokenSalesChecklist` |
| Taxes | Each rule says who charges it: `provider_included` / `provider_added` (the provider as merchant of record: never added again by TokenBlox) or `tokenblox_added`. No rate is ever assumed | `economy.taxFor`, Admin → Finance → Taxes |
| Profitability | Margin = provider settlement − backing − other costs. Estimates per package × country from the owner's NOWPayments fee estimate (percent, fixed, payment method, conversion, settlement), tax rules, expected refunds/chargebacks and business tax; missing inputs are listed. Actual margins come from the verified settlement. Losses alert the owner once; prices are never changed automatically | `economy.marginEstimates`, `actualMargins`, `recordOrderMargin`, `checkPriceProfitability`; Admin → Finance → Margins |

Sanctions: TokenBlox blocks countries (fail closed) but does no name screening. The payment and payout providers' own screening applies.

## 18b. PostgreSQL finance storage (built, switched off)

`lib/financeStore/` makes PostgreSQL the authority for every money record when
`FINANCE_DATABASE_URL` is set. It is off by default; nothing changes until the owner sets it.

- **Write order.** `saveDb` sends everything the request changed (new ledger and journal
  entries, orders, withdrawals, holds, gift card redemptions, finance and country settings) to
  PostgreSQL in one SERIALIZABLE transaction, then writes the JSON file. If PostgreSQL refuses,
  the request's changes are thrown away and nothing is acknowledged.
- **What the database itself enforces:** ledger, journal and redemption rows can never be
  updated or deleted (triggers); ids, idempotency keys, provider events, provider transactions,
  withdrawal request keys and gift card redemptions are unique; every journal entry balances per
  currency (checked at commit); paid Token pools never go below zero; Real Money owed to players,
  match escrow, payouts in flight and purchased-Token backing never flip sign; a chain-head row
  makes a second server with an old copy fail instead of forking or double-spending.
- **Start-up:** migrations run once each under an advisory lock. An empty database imports the
  JSON history only after every seal checks out; each entry is stored with its exact original
  text, so seals and the ledger key are untouched. A database that is ahead of the file (a crash
  between the two writes) is copied back into memory. A file whose history differs is refused.
- **When the database is down** ordinary saves (chat, settings) continue and every money change
  is refused; Admin → Security shows a critical issue.
- **Tests:** `npm run test:financepg` starts a throwaway PostgreSQL (Unix socket only) and runs
  migration, import, tampered import, every constraint, the full money flow, a stale server, a
  real two-process race on the same Tokens, crash recovery, `saveDb` in a sandbox and an
  unreachable database. Without PostgreSQL binaries it reports "skipped".
- **Not done (needs the owner):** creating the production database, backups for it (for example
  managed point-in-time recovery) and switching it on. Real money stays off until then.

## 18c. The backed economy (final requirements, October 2026)

**Rule:** every spendable Token is backed by $1 of real money. Nothing on the website creates
spendable value from nothing. The code is `lib/economy.js` and `lib/finance.js`; the audit
of every feature is in `docs/financial/AUDIT.md`.

### Wallets

| Wallet | What it holds | Withdrawable | Can be spent on |
|---|---|---|---|
| Tokens, backed (`funded`, `funded_pending`) | bought Tokens, paid gift cards, owner and staff grants, funded prizes, transfers of backed Tokens | never | shop, VIP, services, cash-prize stakes (once cleared), tips (once cleared) |
| Tokens, legacy (`promo`) | everything from before. Kept, never deleted, never turned into backed Tokens | never | cosmetics, VIP and legacy-only Token matches while the owner allows it; the owner can freeze them |
| Real Money (`player:<id>:cash:*`) | cash-prize winnings (held at least 3 days), funded cash grants | yes, after checks | cash stakes and shop purchases (the player chooses) |

The wallets never merge. Buying Tokens never creates Real Money. Only a won cash-prize match does.

### Accounts (USD cents, double-entry journal)

| Type | Accounts |
|---|---|
| Assets | `provider:<p>:settled` (counted), `provider:<p>:clearing` (shown, never counted) |
| Obligations | `player:<id>:token_backing`, `player:<id>:cash:available/hold/withdrawal`, `giftcard:*`, `match:<id>:escrow`, `payout:in_flight`, `deferred:sale:<id>` (paid, not yet earned), `reserved:<purpose>` (prizes, staff budgets, staff gift cards, waiting grants), `tax:payable:<CC>` / `tax:withheld:<CC>`, `payable:*` (sellers, none yet) |
| Business | `revenue:shop`, `revenue:vip`, `revenue:services`, `revenue:match_fees`, `revenue:purchase_fees`; `expense:*` (provider fees, chargebacks and chargeback losses, owner grants, staff budgets, tournament and giveaway prizes, gift card value, purchase bonuses, referrals); `equity:owner_capital` |

### Reserve rule

- `required = ceil(obligations × reserveMinPercent / 100) + chargeback reserve`.
- The chargeback reserve is `chargebackReservePercent` of card and wallet sales in the last
  120 days.
- `available business funds = max(0, settled money − required)`.

Each obligation is counted once, in one class. Clearing money is never counted. When settled
money is below `required`:

- reserves are "short";
- new cash commitments stop (`cash.open`);
- grants, prizes and gift cards are refused (`fundingProblem`);
- the owner is told once (`reserveWatch`).

With the decided 120% and no business money of its own, TokenBlox is short as soon as anyone
buys Tokens. The owner must deposit capital (or earn revenue) before cash features can open.

### Revenue

- A sale (`economy.sell`) moves the backed or Real Money payment into `deferred:sale:<id>`
  and delivers in the same step.
  - If delivery fails, the payment is returned and nothing is earned.
  - If it succeeds, the money becomes revenue: shop items at once, VIP day by day.
- Legacy Tokens can still pay (while allowed), but they carry no money and earn nothing.
- A refund reverses what was earned and gives the payment back in the same form.
- Cash-prize matches earn only the 10% fee.
- Taxes collected are obligations, never revenue.
- Direct provider purchases (`kind: product`) issue no Tokens. They are delivered on capture
  and earned the same way.

### Legacy balances: identification and migration plan (not run)

1. **Identify.** Run `node scripts/finance-legacy-review.js <backup.json> --csv legacy.csv`
   on a production backup. It is read-only. It lists every player's legacy balance by source
   (starting credits, staff credits, Token requests, prizes, gift cards, match results, tips)
   and flags credits whose notes mention payments.
2. **Verify.** For each approved Token request or money-related credit, the owner matches it
   against PayPal, bank or Discord records.
3. **Decide (owner, in writing), per group.** Options:
   - keep as legacy (the default);
   - freeze (`legacyTokensUsable = false`);
   - for credits proven to have been paid for, convert them to backed Tokens with a new,
     linked, audited entry, funded by depositing the matching money as owner capital.

   Old entries are never edited.
4. **Execute** in a reviewed migration script, with a dry run, a backup first and an audit
   entry. The ledger key is never changed.

Until then, legacy Tokens can never reach cash, and their total can only shrink: the
`legacy_supply_grew` check guards against new ones.

### Safe merge and deployment order (for the owner's approval)

1. #48 design → #49 ledger v2 → #50 owner/MFA → #51 payments → #52 cash → #53 countries →
   #54 analytics → #55 decisions → #56 PostgreSQL → the backed-economy PR.

   These PRs are stacked, so merge them in this order or squash the stack.
2. Before deploying:
   - take a full backup (Admin → Security);
   - keep `LEDGER_SECRET` / `data/ledger.key` unchanged;
   - leave `FINANCE_DATABASE_URL` unset at first.
3. After the first start, check that the legacy baseline was recorded and that Admin →
   Security shows no critical issues. Run the legacy review.
4. Set up PostgreSQL (with backups):
   - set `FINANCE_DATABASE_URL`;
   - restart;
   - check that the import says "in sync" and that Security is clean.
5. Real money stays off until every launch condition is met and the owner approves:
   - a provider approved in writing;
   - KYC;
   - legal approval;
   - countries enabled;
   - reserves funded.

## 18. Decisions the owner needs to make

1. **The Token price:** how many Tokens equal $1? Once the first funded Token exists, it can't change without a reviewed migration.
2. **Existing balances:** confirm that every Token that exists today, including approved "Token requests", becomes **promotional**. Was real money ever paid off-site for Tokens? If so, those need a separate, evidence-based decision.
3. **The free 100-Token starting credit:** keep it (promo) or change it?
4. **Clearing window** for purchases (for example 7 days), and the hold length for new winners.
5. **Platform fee** for cash matches (10 % like Token matches?), and whether there are withdrawal fees.
6. **Withdrawal limits:** $20 minimum and $100 maximum confirmed. Velocity defaults? (Proposed: 3 per 24 h, $300 per day, $1,000 per week, $2,500 per month, 1 pending at a time, 7 days for new accounts, 72 h after a destination change.)
7. **Reserve minimum coverage** (proposed 110 %) and chargeback reserve percent (proposed 10 % of the last 120 days of purchases).
8. **Payment and payout providers** to apply to, after legal advice.
9. **KYC provider,** and from which amount KYC is required (proposed: before the first withdrawal).
10. **Manual payouts:** do you ever want to pay out by hand? Recommended: **no**, because the system can't verify a hand payout.
11. **PostgreSQL** before launch (recommended), and the hosting plan for it.
12. **Countries** to allow first, after legal review.
13. **Delayed actions:** threshold (proposed $100 of cash or funded value) and delay (24 h). Is there a second person who could approve instead?
14. **Staff promo budgets** (proposed: 0 until you set them per staff member).
15. **The lawyer:** who reviews the terms in section 15 before launch.
