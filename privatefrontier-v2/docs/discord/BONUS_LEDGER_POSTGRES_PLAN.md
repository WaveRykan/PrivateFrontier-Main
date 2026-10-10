# Bonus Token ledger in PostgreSQL: risk review and migration plan

Status: **PLAN ONLY. Nothing here is implemented.** No schema, code, live balance or production setting has been changed. Every step below needs the owner's explicit approval, and the implementation will be a separate, reviewable change (owner decision 6, final).

## 1. Where Bonus Tokens live today

- `lib/promo.js` appends entries to `db.promoLedger` in the main JSON data (`data/db.json`).
- Each entry carries `userId`, `amountCents` (positive is a credit, negative a debit), `type`, `source`, `idemKey`, `balanceBeforeCents`, `balanceAfterCents` and an HMAC seal. Each seal covers the previous seal (key `security.derivedKey('promo-ledger-v1')`).
- Balances are computed from the entries, with a cache. A debit is refused if it would go below zero.
- The ledger is kept fully apart from backed Tokens:
  - it never writes to `db.ledger`, the finance journal, revenue or Real Money;
  - it is not mirrored to PostgreSQL. `lib/financeStore` commits only `db.ledger`, `db.finance.journal` and the finance records.

## 2. Durability and consistency risks (reviewed)

| # | Risk | Today | Severity |
|---|------|-------|----------|
| R1 | **Split commit with PostgreSQL on.** A Bonus purchase writes a sale order. The order is part of `db.finance` records and goes to PostgreSQL first. The Bonus debit is only in JSON. A crash after the PostgreSQL commit but before the JSON write leaves an order "paid with Bonus Tokens" with no matching debit. | Possible whenever `FINANCE_DATABASE_URL` is set. | High |
| R2 | **Crash recovery does not cover Bonus entries.** `financeStore.pullMissing` restores ledger and journal entries from PostgreSQL after a crash. Bonus entries written in the lost window are gone; a credited prize can simply disappear. | Possible | High |
| R3 | **No database-level guard against overspending or duplicates.** Never going below zero and one-use `idemKey` are enforced only in application memory. This is safe with one server (POSTs are serialized). It is not safe with two servers or a mistaken direct file edit. | Single server today | Medium |
| R4 | **Tamper evidence relies on the app alone.** The HMAC chain detects edits, but the JSON file can be rewritten by anyone with disk access. No append-only rule enforces it, and a removed tail is only noticed by the chain or count check. | Detected, not prevented | Medium |
| R5 | **Reporting.** Analytics and reconciliation cannot query Bonus history in SQL alongside the finance tables. | Low impact | Low |

Not a risk today: Bonus Tokens can't become withdrawable or backed through storage. They are never in `fin_ledger` (its `pool` check allows only `promo`, `funded_pending` and `funded`; the legacy `promo` pool is a different thing). They are never in journal accounts. The PostgreSQL design below keeps that separation.

## 3. Proposed design

### 3.1 Schema: new migration v4 "bonus ledger" (additive only; shipped migrations are never edited)

```sql
INSERT INTO fin_chain_heads (chain) VALUES ('promo');

CREATE TABLE fin_promo_ledger (
  seq bigint PRIMARY KEY,                       -- position in the chain, no gaps
  id text NOT NULL UNIQUE,                      -- pbl_…
  user_id text NOT NULL,
  amount bigint NOT NULL CHECK (amount <> 0),   -- cents of Bonus Tokens, + credit / − debit
  type text NOT NULL,                           -- giveaway_prize, tournament_prize, shop_purchase, shop_refund, adjustment, …
  source_kind text, source_id text,
  idem_key text UNIQUE,                         -- one use, enforced by the database
  actor_user_id text,
  balance_before bigint NOT NULL CHECK (balance_before >= 0),
  balance_after  bigint NOT NULL CHECK (balance_after  >= 0),
  CHECK (balance_after = balance_before + amount),
  seal text, seal_v smallint,
  created_at timestamptz NOT NULL,
  raw jsonb NOT NULL, raw_text text NOT NULL    -- exact sealed text, as for fin_ledger
);
-- Append only: fin_forbid_change() (already used by fin_ledger) refuses UPDATE and DELETE.
CREATE TRIGGER fin_promo_ledger_append_only BEFORE UPDATE OR DELETE ON fin_promo_ledger
  FOR EACH ROW EXECUTE FUNCTION fin_forbid_change();

CREATE TABLE fin_promo_balances (
  user_id text PRIMARY KEY,
  amount bigint NOT NULL CHECK (amount >= 0)    -- never negative, even across servers
);
-- Maintained by an AFTER INSERT trigger on fin_promo_ledger (UPDATE first, then INSERT; the
-- same pattern as the fund pool balances), so a balance can never drift from its entries.
```

- Bonus Tokens get their own tables and their own chain head. They can never be inserted into `fin_ledger` or `fin_journal_lines`, so they can never become backed Tokens or Real Money.
- The balance trigger follows `fin_ledger_balance()` in `schema.js`. The SQL above shows the intent; the final migration is written and tested only after approval.

### 3.2 Application changes (in `lib/financeStore`, no change to Bonus rules)

- `delta()` adds `promo: db.promoLedger.slice(state.promo)`.
- `commit()` inserts the new Bonus entries in the **same SERIALIZABLE transaction** as the ledger, journal and finance records:
  - it checks and updates the `promo` chain head, using the same position and previous-id check that prevents forks;
  - a database refusal (overspend, duplicate key, fork) throws `FINANCE_DB` and drops the whole request, exactly as for backed Tokens.
  - This closes R1 and R3.
- `pullMissing()` also restores Bonus entries after a crash, closing R2. The existing pending-commit file and commit receipts already make "committed but no answer" certain.
- `integrityIssues()` compares PostgreSQL Bonus balances with the balances in memory, and the chain head with the last seal.
- PostgreSQL becomes the authority, with JSON as the working copy, the same model already used for the Token ledger. Without `FINANCE_DATABASE_URL`, nothing changes.

### 3.3 What each requirement maps to

- **Atomic credits and debits:** one transaction with the request's other money changes; refused means nothing written.
- **Durable across crashes and restarts:** committed to PostgreSQL before the JSON file; recovered by `pullMissing`.
- **Idempotent:** `UNIQUE (idem_key)` plus the existing application keys:
  - `giveaway:<id>:<user>`;
  - `tournament:<id>:<user>:<place>`;
  - `sale:<id>:bonus` and `sale:<id>:bonus-refund`;
  - `adj:<id>`.
- **Safe concurrent spending:** chain-head row lock plus `balance_after >= 0` and `fin_promo_balances.amount >= 0`.
- **Tamper evidence:** the existing HMAC chain, plus append-only triggers, plus the chain head count and last seal.
- **Correct refunds and prizes:** unchanged code paths; their idempotency keys become database-unique.
- **Recovery from interrupted operations:** pending-commit file, commit receipts and `outcomeOf`, as for the Token ledger.
- **Website and database consistent:** commit before JSON write; integrity check on start and on the tick.

## 4. Migration plan

1. **Backup:** `pg_dump` of the finance database, a copy of `data/db.json`, and a check that `data/ledger.key` / `LEDGER_SECRET` is present (the seal key). Checksums are recorded in the deploy note.
2. **Deploy the code with Bonus mirroring off.** A new switch, `PROMO_LEDGER_PG=1`, enables it; default off. Migration v4 creates empty tables only. Bonus spending stays switched off during the move (owner switch).
3. **Validate the existing data before import:**
   - verify the whole HMAC chain;
   - check that no balance is negative;
   - check that every `idemKey` is unique;
   - check that every `balanceAfterCents` equals the running sum.
   - Any failure stops the import and nothing is written.
4. **Import** in one transaction:
   - write every existing entry in order, with its exact raw text and seal;
   - set the `promo` chain head;
   - write a `fin_imports` row with counts and a hash of the source.
5. **Reconcile:**
   - per player, the JSON balance must equal `fin_promo_balances`;
   - Bonus sale orders (`paidBonusCents`) must match their debit entries;
   - Bonus giveaway and tournament prizes must match their credit entries.
   - Differences are reported to the owner and never fixed automatically.
6. **Turn mirroring on** (`PROMO_LEDGER_PG=1`). Watch the integrity check, then re-enable Bonus spending if the owner wants it.

**Rollback:**
- Set `PROMO_LEDGER_PG=0`, or deploy the previous version. The tables stay (never dropped) and the JSON ledger is complete, because it is written on every request.
- When mirroring is turned on again, the chain-position check sees the gap: the commit refuses with `FORK`, and a small catch-up import adds the missing tail after the same validation.
- If anything is in doubt, restore from the backups taken in step 1.

## 5. Testing (synthetic or copied data only, never live)

New scenarios in `scripts/finance-pg-smoke.js`. It already runs a real PostgreSQL 16 in a temporary folder.

- Import of a synthetic ledger, plus a copied database only if the owner approves; balances reconcile.
- Crash after the PostgreSQL commit but before the JSON write: restart restores the Bonus entry.
- Two servers spend the same Bonus balance at once: one succeeds, the other is refused.
- Duplicate `idemKey` is refused by the database.
- `UPDATE` or `DELETE` on `fin_promo_ledger` is refused.
- A broken chain refuses the import.
- Refunds and prize payouts stay single.
- A database refusal drops the whole request: no half sale.
- Rollback and catch-up.

## 6. Needs owner approval

- This design and the new switch `PROMO_LEDGER_PG`.
- Running the import on production data, and when.
- Whether a copy of production data may be used for a rehearsal.
- The deployment window, with Bonus spending off during the move.
