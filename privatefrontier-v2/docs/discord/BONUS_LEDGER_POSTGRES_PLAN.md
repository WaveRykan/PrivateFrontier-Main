# Bonus Token ledger in PostgreSQL: risk review and migration plan

Status: **PLAN ONLY. Nothing here is implemented.** Approved in principle by the owner on 2026-10-10 (synthetic data only); the strengthened rollback plan (section 4a) must be reviewed before implementation or any production migration. No schema, code, live balance or production setting has been changed. Every step below needs the owner's explicit approval, and the implementation will be a separate, reviewable change (owner decision 6, final).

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

**Rollback:** see section 4a. In short: the tables are never dropped, nothing is lost in either direction, and every rollback is rehearsed on synthetic data first.

## 4a. Rollback plan (strengthened after the owner's review, 2026-10-10)

Status: **for the owner's review. Nothing here has been run.** Synthetic data only; production is never touched without a separate, explicit approval.

### Principles

- **Nothing is ever deleted.** Migration v4 is additive. Rolling back never drops `fin_promo_ledger`, `fin_promo_balances` or the `promo` chain head, never edits an entry, and never rewrites a seal or `raw_text`.
- **No entry may exist on only one side when the authority changes.** With mirroring on, a request commits to PostgreSQL first and then writes the JSON file, so a crash in between can leave an entry only in PostgreSQL. Every rollback therefore copies such entries back to JSON first (catch-up), and only then switches PostgreSQL off.
- **Money keeps moving only when both sides agree.** Bonus spending and Bonus prize payouts are paused (owner switch) for the whole rollback, and only resumed after the reconciliation in step R5 matches exactly.
- **Differences are reported, never fixed automatically.** Any mismatch stops the rollback at that step and goes to the owner with the exact entries involved.

### When to roll back (triggers)

| Trigger | Who decides | Rollback |
|---|---|---|
| Integrity check reports a Bonus chain, count or balance difference between PostgreSQL and JSON | Owner (alert on Admin → Security) | Full rollback (R1–R7) |
| PostgreSQL refuses Bonus commits repeatedly (`FINANCE_DB`) after a deploy | Owner | Full rollback |
| PostgreSQL unavailable for longer than the owner accepts | Owner | Emergency rollback (E1–E4) |
| A bug in the new code path (wrong balance shown, spending refused wrongly) | Owner | Full rollback, then a fix as a new reviewed change |

### Before switching mirroring on (preconditions)

1. Backups taken and **a restore rehearsed** on a separate synthetic database: `pg_dump` restored into an empty PostgreSQL, and a copy of `data/db.json` loaded by a test server. Checksums recorded.
2. `data/ledger.key` / `LEDGER_SECRET` present and backed up (without it no seal can be checked).
3. The rollback below was run end to end on synthetic data in the same release, including the crash case (R3).
4. The owner knows the two switches: `PROMO_LEDGER_PG` (mirroring) and the Bonus spending switch (Admin → Finance).

### Full rollback (PostgreSQL reachable)

- **R1 Pause.** The owner turns Bonus spending off. Bonus prize payouts are held: giveaways and tournaments with Bonus prizes keep their prizes pending; nothing is paid and nothing is lost.
- **R2 Freeze the starting point.** Record the PostgreSQL `promo` chain head (count, last id, last seal) and the JSON ledger's count, last id and last seal.
- **R3 Catch-up to JSON.** Every PostgreSQL entry missing from JSON (only possible after a crash between the two writes) is copied to JSON in order, with its exact sealed text. The pending-commit file and commit receipts confirm which requests these were. The HMAC chain is checked across the joined list. If anything does not chain, stop and report.
- **R4 Switch off.** Set `PROMO_LEDGER_PG=0` and restart. JSON is now the only working copy, as before the migration. The PostgreSQL tables stay, untouched.
- **R5 Reconcile.** Per player: JSON balance = the balance computed from the PostgreSQL entries. Total count, last id and last seal are equal on both sides. Bonus sale orders match their debits; Bonus prizes match their credits. Any difference: stop, report, keep spending paused.
- **R6 Resume.** Only after R5 matches: the owner turns Bonus spending back on and held Bonus prizes are paid. Each payout's `idemKey` prevents a double payment.
- **R7 Record.** The audit log gets one entry with the counts, last seals and the reason.

### Emergency rollback (PostgreSQL unreachable or damaged)

- **E1** Pause Bonus spending and Bonus payouts (as R1).
- **E2** Read the pending-commit file and commit receipts: they list every request that may have committed to PostgreSQL without reaching JSON. These requests, and only these, are uncertain.
- **E3** Set `PROMO_LEDGER_PG=0` and restart on the JSON copy. Check the JSON chain from start to end.
- **E4** Give the owner the list from E2 (player, amount, type, request). Nothing is credited or debited again automatically. When PostgreSQL is back, R3 and R5 settle the list exactly: an entry PostgreSQL has is copied, one it does not have never happened.

### Code rollback (deploying the previous version)

Run the full rollback (R1–R5) **before** deploying an older version, because older code does not read the PostgreSQL Bonus tables. The previous version then runs on the complete JSON ledger exactly as today.

### Turning mirroring on again after a rollback

- New entries were written only to JSON during the rollback. The commit's chain-position check sees the gap and refuses with `FORK`, so nothing forks silently.
- A catch-up import (the same validation as migration step 3) adds the missing tail to PostgreSQL in one transaction, then R5 reconciles before spending resumes.

### Rollback tests (synthetic data only, in `scripts/finance-pg-smoke.js`)

- R1–R7 end to end: on, write, roll back, reconcile, resume; balances identical.
- A crash after the PostgreSQL commit and before the JSON write, then roll back: R3 copies the entry and no Bonus Token is lost or doubled.
- A damaged chain during R3: the rollback stops with nothing changed.
- Emergency rollback with PostgreSQL stopped: E2 lists exactly the uncertain requests; after PostgreSQL returns, R3/R5 settle them.
- A code rollback after R1–R5: the older code's tests pass on the JSON ledger.
- Mirroring back on after a rollback: `FORK` refusal, then catch-up import, then reconciliation.
- Held Bonus prizes paid after resume exactly once (`idemKey`).

## 5. Testing (synthetic data only, never live or copied data: owner answer 2026-10-10)

New scenarios in `scripts/finance-pg-smoke.js`. It already runs a real PostgreSQL 16 in a temporary folder.

- Import of a synthetic ledger; balances reconcile.
- Crash after the PostgreSQL commit but before the JSON write: restart restores the Bonus entry.
- Two servers spend the same Bonus balance at once: one succeeds, the other is refused.
- Duplicate `idemKey` is refused by the database.
- `UPDATE` or `DELETE` on `fin_promo_ledger` is refused.
- A broken chain refuses the import.
- Refunds and prize payouts stay single.
- A database refusal drops the whole request: no half sale.
- Rollback and catch-up.

## 6. Needs owner approval

- This design and the new switch `PROMO_LEDGER_PG` (approved in principle on 2026-10-10, synthetic data only).
- The strengthened rollback plan in section 4a (review requested before any implementation).
- Running the import on production data, and when.
- ~~Whether a copy of production data may be used for a rehearsal.~~ Answered 2026-10-10: synthetic data only.
- The deployment window, with Bonus spending off during the move.
