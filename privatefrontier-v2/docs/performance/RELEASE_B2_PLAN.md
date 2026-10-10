# TokenBlox Release B2 — PostgreSQL scalability upgrade (plan; B2-0 preparation built, inactive)

Status: **B2-0 (preparation) is built and tested; nothing is switched on.** The owner approved
B2-0 only (section 16). The schema, row mapping, change tracker, shadow verifier and the
import/export/verify tools exist (sections 17–19) but the running site does not use them:
`db.json` stays the only store, nothing was deployed, and no production data was read or
written. B2-1 and any production migration need a separate approval. No financial calculation,
Xsolla, payment, withdrawal or Token-balance code is changed; where a later stage would touch the
finance storage *transport*, it is called out and needs a separate finance review.

Every number is labelled **measured** (taken on the 4 vCPU / 15 GB test machine, local
PostgreSQL 16 over a Unix socket, `fsync=on`, `synchronous_commit=on`, synthetic data) or
**estimated**. Railway adds network round-trips that a Unix socket does not have, so measured
database latencies are lower bounds.

## 0. Summary

**The problem (measured, Release B).** Every player action calls `saveDb()`, which re-checks the
whole database (`normalizeDb`, 337 lines over every player, match, tournament, team, session and
ticket), turns all of it into one JSON string and rewrites `db.json`. At 10 000 registered
players that costs 0.55–0.9 s per action and actions run one at a time, so the site manages
~1–1.5 actions/s. At 100 000 it is ~12 s per action, and at ~150 000–200 000 the string is too
long for V8 to create at all.

**What PostgreSQL costs instead (measured, throwaway benchmark of the proposed tables):**

| | 10 000 players | 100 000 players | 1 000 000 players |
|---|---|---|---|
| Commit of one player action (match row, 2 player rows, 1 event, 2 notifications) | **1.9 ms** p50, 3.5 ms p95 | **1.9 ms** p50, 3.5 ms p95 | **2.4 ms** p50, 4.2 ms p95 |
| Same small transaction, 8 connections at once | 3 246 / s | 3 431 / s | 1 695 / s (cold cache) |
| Session + player lookup (every request) | 0.36 ms p95 | 0.53 ms p95 | 0.95 ms p95 |
| Match history, newest 20 | 0.66 ms p95 | 0.43 ms p95 | 0.99 ms p95 |
| Leaderboard top 50 / open matches / unread count | < 0.9 ms p95 | < 0.6 ms p95 | < 0.7 ms p95 |
| Database size | 49 MB | 418 MB | 2.6 GB |
| Import from db.json | 2.6 s | 21 s | (generated in SQL) |

The cost of an action stops depending on how many players are registered. That is the whole
point of B2: **write only the rows an action changed, in one transaction.**

**Recommended path** (each stage shippable, reversible, and approved separately):

| Stage | What | Lifts | Effort (estimate) |
|---|---|---|---|
| **B2-0** Preparation | Per-record normalization, change tracking (tests only), app schema, import/export/verify tools, staging database | nothing yet; makes the rest safe | 1–2 weeks |
| **B2-1** Row store, one instance | Same in-memory code, but each save commits only the changed rows to PostgreSQL (dual-write first, then PostgreSQL primary) | actions/s: ~1 → ~100+ at 10 000 registered (estimate) | 2–3 weeks incl. dual-write soak |
| **B2-2** Bounded memory | History, old notifications, audit and chat read from PostgreSQL on demand; only the hot set stays in memory | registered players no longer limited by RAM | 2–3 weeks |
| **B2-3** Several instances, one writer | Read instances serve pages from PostgreSQL; actions forwarded to one writer | page views scale out; actions ~60–150/s (estimate) | ~2 weeks |
| **B2-4** Concurrent writers | Actions run as database transactions with row locks instead of one global queue | actions scale out (100 000+ online) | 6–10 weeks |

Money stays on the existing finance tables and code. The recommended coexistence is one
PostgreSQL database with the finance tables and the new app tables committed in **one
transaction per request** (section 9, option A), which changes only how the finance store sends
its commit, not what it commits — a finance review is required before that step.

## 1. Current architecture (inspected)

- **Storage:** `lib/store.js` — `loadDb()` keeps one shared in-memory object (`liveDb`),
  reloaded only when the file's mtime changes. `saveDb()` = `normalizeDb(db)` → finance commit
  (`lib/financeStore`, only when `FINANCE_DATABASE_URL` is set) → `JSON.stringify` → write temp
  file → fsync → rename → fsync directory. A failed request is undone by dropping the in-memory
  copy and re-reading `db.json` (`discardUncommitted`, 0.2–0.7 s at 10 000 players, ~12 s at
  100 000).
- **Collections** (top-level arrays in `db.json`): users, sessions, matches (with `events`,
  chat, reports, votes inside each match), matchmakingQueue, matchOffers, tournaments,
  tournamentTemplates, teams, teamInvites, supportRequests (messages inside), notifications,
  auditLog, securityEvents, adminActions, referrals, playerMarkers, announcements, bannedIps,
  giveaways, inviteCodes, tokenPurchaseRequests, giftCards, ledger, plus `settings` and `finance`.
  Measured share of a 10 000-player file: ledger 6.7 MB, notifications 6.3 MB, matches 5.7 MB,
  users 5.5 MB, sessions 2.6 MB.
- **Code surface (measured by search):** ~900 direct `db.<collection>` references in 31 files
  (20 400 lines in `server.js` + `lib/`), 261 `saveDb()` call sites (v9.js 129, server.js 76,
  financeRoutes 28, …). All request handlers are synchronous code working on the shared object;
  POSTs run one at a time (`security.serialize`); network calls are never awaited inside a POST.
- **Files on the Railway volume** besides db.json: `backups/`, `uploads/` (support files),
  `backgrounds/` (owner uploads), `ledger.key`, `ledger.head`, `finance-pending.json`.
- **In-process state** (lost on restart, per instance): idempotency keys (`idemSeen`), rate
  buckets, action cooldowns, IP strikes, POSTs in flight, `memo`/`snapshot` caches, the lookups
  added in Release B, invoice-in-progress guards, bot online marker.
- **Existing PostgreSQL (finance only, `lib/financeStore/`):** switched on by
  `FINANCE_DATABASE_URL`. Tables `fin_ledger`, `fin_journal`, `fin_journal_lines`,
  `fin_pool_balances`, `fin_account_balances`, `fin_records` (orders, withdrawals, holds, … as
  jsonb with unique partial indexes), `fin_giftcard_redemptions`, `fin_chain_heads`,
  `fin_imports`, `fin_commits` (commit receipts). Append-only checks in the schema; sealed entries
  stored byte for byte (`raw_text`). The driver (`pg` 8.13.1) runs on a **worker thread**; the
  main thread waits with `Atomics.wait`, so `saveDb` stays synchronous. Each save sends a
  **delta**: new ledger/journal entries plus finance records whose hash changed (it hashes every
  finance record each save — fine for the few finance records, far too slow for users/matches).
  A lost answer is resolved through the `fin_commits` receipt, never guessed. On start-up the
  database wins: entries the JSON file lacks are copied back into memory.

## 2. Goals, non-goals and rules

Goals: an action costs a few milliseconds regardless of registered players; no data loss or
corruption under simultaneous actions; every existing account, match, ranking, cosmetic,
permission and setting preserved exactly; a path to several Railway instances.

Non-goals for B2: changing money logic, balances, the ledger seal or Xsolla/PayDo; changing
the visual design; changing game rules.

Rules kept: production data is never reset or modified by tests; migration runs only after
approval, rehearsed on staging first; nothing is deployed or merged automatically; security
controls are not weakened (sessions stay hashed; least-privilege database roles are added).

## 3. Why not the obvious alternatives

| Option | Why not (now) |
|---|---|
| Rewrite every handler to SQL at once | ~900 references and 261 save sites in synchronous code; months of work with a long period where nothing ships; highest risk of behaviour changes. It is the end state (B2-4), reached gradually. |
| Keep JSON, write per-collection files | Still rewrites whole collections (users 5.5 MB at 10 000), still one process, no constraints. |
| Hash every record each save to find changes (as the finance store does) | Hashing means stringifying everything: as slow as today's save. |
| Explicit `markDirty()` calls at every write | 261+ write sites; one missed call silently loses data. Used only as a fallback for hot paths if the tracker below is too slow, and always checked by the shadow verifier. |
| Event sourcing | Large redesign of every feature. |

## 4. How B2 avoids rewriting the whole database (B2-0 / B2-1)

The in-memory model and all handler code stay as they are. Only the persistence layer changes:

1. **Change tracking.** At load, each record in a tracked collection is wrapped in a `Proxy`
   (nested objects lazily, cached in a `WeakMap`). Any `set`/`delete` anywhere inside a record
   marks *that record* (`collection`, `id`) dirty and, on the first write in the request, keeps a
   **pre-image** (`structuredClone` of the record) for rollback. Collection arrays are proxied too:
   `push`, `splice`, index assignment and `length` changes record inserts and deletes. Replacing a
   whole array (`db.sessions = db.sessions.filter(...)`, used by sweeps) is caught by a proxy on
   the root object and diffed by id once (rare, O(n)).
2. **Per-record normalization.** `normalizeDb` is split into: one-time migrations (run by the
   importer), per-record normalizers (`normalizeUser`, `normalizeMatch`, …) run only on dirty
   records before commit, and cheap global settings normalization. An equivalence test proves the
   split gives exactly the same result as today's `normalizeDb` on varied databases.
3. **Commit.** `saveDb()` builds a change set from the dirty records (indexed columns extracted,
   the full record as `data`), commits it in **one transaction**, then clears the dirty set. With
   the synchronous worker-thread pattern the finance store already uses, handlers stay synchronous.
   Statements are batched (one multi-row upsert per table, one round trip where possible) because
   on Railway each round trip costs network time.
4. **Rollback of a failed request** restores the pre-images of that request's dirty records (no
   file re-read), so a refused commit or a thrown error leaves memory exactly as before.
5. **Shadow verifier.** In tests (all existing suites) and, at a low sampling rate, on staging:
   after a commit, a full structural diff confirms the dirty set covered every change. Any missed
   change fails the test. This is what makes automatic tracking safe.
6. **Lost answers.** Like `fin_commits`, every app commit writes a receipt row in the same
   transaction; a commit whose answer is lost is resolved by reading the receipt, never guessed.
7. **db.json** stops being written on every save. During dual-write it is still the primary;
   after cut-over it becomes a periodic export (and on graceful shutdown) for rollback, while
   Railway's PostgreSQL backups and point-in-time recovery become the real backup.

Overhead measured in B2-0 (gate): proxied reads are slower than plain objects. Gate: page p95
must stay within 10 % of Release B; otherwise read-only work uses an unproxied view (reads never
need tracking) or moves to SQL (B2-2). **Result: proxied reads fail the gate** (section 17.3:
a full scan of 10 000 players and matches is 30–55× slower, the profile page 16 → 245 ms). B2-1
therefore uses **tracked writes, plain reads**: GET pages get the plain objects, actions (POSTs,
ticks, bot API writes) get the tracked view, and the shadow verifier proves in every test run that
no write slipped through an untracked path (section 18).

## 5. Schema (app schema, non-financial)

Principle: **columns for what is searched, sorted, joined or constrained; the complete record
in `data jsonb`**, so every field is preserved without enumerating ~100 fields, and new fields
need no migration. Large child lists move out of their parent rows so appending a chat line does
not rewrite the match.

| Table | Key columns | Constraints / indexes |
|---|---|---|
| `app_users` | id PK, discord_id, username_lower, roblox_user_id, rating, rated_matches, is_staff, created_at, updated_at, version, data | UNIQUE discord_id; UNIQUE username_lower; UNIQUE roblox_user_id (partial, not null); btree (rating DESC NULLS LAST) for leaderboards; btree created_at |
| `app_previous_usernames` | username_lower PK, user_id | old profile links redirect |
| `app_sessions` | token_hash PK, user_id, expires_at, data | btree user_id; btree expires_at (sweeps) |
| `app_matches` | id PK, status, game, mode, region, visibility, prize_type, tournament_id, created_at, started_at, settled_at, version, data | partial btree (created_at DESC) WHERE status is open; btree (tournament_id); btree settled_at |
| `app_match_players` | (match_id, user_id) PK, side, created_at | btree (user_id, created_at DESC) for history/profile/recent opponents |
| `app_match_events` / `app_match_chat` | (match_id, seq) PK, created_at, data | append-only |
| `app_match_reports` | (match_id, reporter_id) PK, data | **one report per captain** |
| `app_active_match` | user_id PK, match_id | **one unfinished match per player** (enforced by the database) |
| `app_tournaments` | id PK, status, starts_at, created_at, deleted_at, data | partial index on open statuses |
| `app_tournament_players` | (tournament_id, user_id) PK, joined_at, seed | nobody registers twice; capacity checked under a row lock on the tournament |
| `app_teams`, `app_team_members`, `app_team_invites` | ids, team_id, user_id, status, expires_at | UNIQUE (team_id, user_id) |
| `app_support_tickets` | id PK, user_id, status, ticket_group, claimed_by, claim_clock_at, created_at, data | partial UNIQUE (user_id) WHERE status open (one open ticket); btree (status, ticket_group) |
| `app_support_messages` | (ticket_id, seq) PK, discord_message_id, data | UNIQUE discord_message_id (not null) — a retried bot message is stored once |
| `app_notifications` | id PK, user_id, type, created_at, read_at, dm_delivered_at, data | btree (user_id, created_at DESC); partial (user_id) WHERE read_at IS NULL; partial (created_at) WHERE dm not delivered (bot outbox); monthly partitions |
| `app_audit_log`, `app_security_events` | id PK, created_at, actor/ip/type, data | btree created_at, actor, type; monthly partitions |
| `app_giveaways`, `app_referrals`, `app_player_markers`, `app_announcements`, `app_banned_ips`, `app_invite_codes`, `app_match_offers`, `app_matchmaking_queue`, `app_tournament_templates`, `app_admin_actions` | id PK + the few columns each page filters on, data | per page |
| `app_settings` | key PK, data, version | `finance` and `countries` keys are **excluded** (owned by the finance store) |
| `app_idempotency` | key PK, created_at, response | once-only form submits across restarts/instances (B2-3) |
| `app_commits` | id PK, committed_at | receipts for lost answers |
| `app_schema_migrations` | version PK | append-only migrations, like the finance schema |

**Stays with the finance store, untouched:** `ledger`, `finance.*`, `giftCards` (+ redemptions),
`settings.finance`, `settings.countries`, the ledger seal, `ledger.key`/`ledger.head`.
`tokenPurchaseRequests` (legacy, can no longer be approved) is copied as plain app data and its
money behaviour is not changed.

**jsonb caveat:** jsonb does not keep object key order. Arrays keep order, and TokenBlox's data
is plain JSON, but a few fields are objects used as maps (for example `match.coveredBy`,
`match.nextVotes`, `user.connectionBlocks`, `settings.rolePermissions`). B2-0 audits every place
that iterates such objects for order-dependent output. Where order matters, either sort
explicitly or store that table's `data` as `json` (keeps the exact text).

## 6. Simultaneous actions: no corruption, no duplicates

**B2-1 and B2-2 (one writer):** the existing one-at-a-time queue still orders every action, so
today's guarantees (proven by the 12 Release B concurrency scenarios) stay. The database adds a
second, independent line of defence: if application code ever had a bug, the constraint refuses
the commit and the request is rolled back.

| Race | Protection in PostgreSQL |
|---|---|
| Two players take the last place in a match | `app_match_players` PK + `app_active_match` PK + version check on the match row (`UPDATE … WHERE id = $1 AND version = $2`) |
| A player in two open matches | `app_active_match` PK (user_id) |
| Duplicate match from a double click / retry | `app_idempotency` key; one match per (creator, form key) |
| Conflicting or duplicate results | `app_match_reports` PK (match, reporter); settlement only via `UPDATE … WHERE status <> 'settled'` returning the row; prize side stays in the finance store's own idempotency keys |
| Settled twice / settled and cancelled | status transition guard in the same conditional update + version |
| Two staff decide one dispute | conditional update on status + one `staff_match_decision` audit row per match (unique partial index) |
| Two staff claim one ticket | `UPDATE … SET claimed_by = $me WHERE id = $1 AND claimed_by IS NULL` (takeover only with the permission) |
| Tournament over capacity / double registration | `SELECT … FOR UPDATE` on the tournament row, then insert; PK (tournament, user) |
| Two open tickets per player | partial unique index |
| Retried Discord message stored twice | unique `discord_message_id` |

**B2-4 (several writers):** the global queue is replaced by per-entity locking: each action runs
in a transaction that locks only the rows it changes (`SELECT … FOR UPDATE` on the match and its
players, in a fixed order — match id, then user ids sorted — to avoid deadlocks), with
`SERIALIZABLE` or version checks on the few cross-entity invariants, and a retry on serialization
failure (max 3, then "busy"). The constraints above stay as the final guard.

## 7. Transactions, connection pooling and timeouts

- **B2-1:** one dedicated write connection on a worker thread (the proven finance pattern),
  `statement_timeout` 5 s, commit wait 15 s like the finance store, receipts for lost answers.
  Each request = one transaction (finance + app, section 9).
- **B2-2:** plus an async **read pool** in the main thread (`pg.Pool`, 5–10 connections) used
  only by GET pages (Release B rule kept: no network awaits inside POST handlers in B2-1..B2-3).
- **B2-3/B2-4:** PgBouncer in transaction-pooling mode in front of PostgreSQL (Railway has a
  PgBouncer template; verify current offering). Per-instance pool 10; total client connections =
  instances × pool, kept under `max_connections` with headroom for migrations and admin.
  `idle_in_transaction_session_timeout` 10 s. `pg` uses unnamed statements by default, which is
  compatible with transaction pooling.
- Read replicas (B2-3+) for leaderboards, profiles and history; anything a player just wrote is
  read from the primary (read-your-writes).

## 8. Preserving every account, match, ranking, cosmetic and permission

1. **Importer** (`scripts/appstore-import.js`): reads a copy of `db.json` (never writes it), runs
   the same validation as start-up (`normalizeDb`, integrity check), and imports every
   collection into an **empty** app schema in one transaction per collection batch. IDs,
   timestamps, ratings, cosmetics (`owned*`, `profileCosmetics`), roles and permissions
   (`staffRole`, `settings.rolePermissions`), Roblox links, previous usernames, VIP state, history
   clears (`matchHistoryClearedBefore`, `recentOpponentsClearedAt`) and every other field are
   carried in `data` unchanged.
2. **Verifier** (`scripts/appstore-verify.js`): row counts per collection; per-record checksum
   of the canonical JSON on both sides; full round trip — export from PostgreSQL and compare
   deep-equal (key order ignored) with the imported file after normalization; the finance store's
   own checks unchanged (ledger seal, journal, balances).
3. **Exporter** (`scripts/appstore-export.js`): rebuilds a `db.json` from PostgreSQL + finance
   tables. This is the rollback tool and is tested on every run (import → export → equal).
4. **Rehearsal on staging** with a copy of a production backup, only if you approve using
   real player data in a private staging environment; otherwise synthetic data at production
   size. Never on production itself.
5. **Cut-over** in a short maintenance window: maintenance mode on (actions paused), final
   `db.json` copy, import, verify, start with the app store in dual-write mode. Estimated import
   time is seconds for today's size (measured 21 s for 100 000 synthetic players locally).

## 9. Coexistence with the financial PostgreSQL system

- **Same PostgreSQL database, separate table namespace** (`fin_*` existing, `app_*` new; or a
  separate `app` schema). The finance schema, its migrations, append-only checks and code are not
  changed.
- **The problem:** today a save commits finance first, then writes the JSON file. Some actions
  change both (a match settles *and* a prize is paid). If the app commit could fail after the
  finance commit succeeded, money would move without the match being marked settled.
- **Option A (recommended): one transaction.** The finance worker's commit accepts the app change
  set and applies it in the same transaction, after the finance statements. Finance SQL,
  calculations, checks and idempotency are unchanged; only the transport carries extra rows.
  Either both commit or neither does. Requires the finance review (it is a change inside
  `lib/financeStore/worker.js` and `index.js`).
- **Option B (no finance change):** two transactions, finance first. If the app commit then
  fails, memory still holds the changes: retry the idempotent upserts; if the database stays
  down, pause actions (503) like money is paused today, and a reconciliation check (finance
  entries reference match ids) flags any match whose prize was paid but whose app row is missing.
  A crash between the two commits needs this check plus staff action. Safe but weaker.
- **Roles:** with option A both sets of statements share one connection, so the app role must
  also write the finance tables. The finance tables' own database checks (append-only, balance
  limits, unique keys) remain the protection. A separate read-only role is used for the read pool
  and reporting.
- Finance start-up recovery (database ahead of the file) stays as is; the app store gets the same
  rule — the database is the truth once it is primary.

## 10. Before running several Railway instances (B2-3/B2-4 checklist)

| In-process today | Must become |
|---|---|
| All data in memory + db.json on a volume | PostgreSQL primary (B2-1), bounded hot cache (B2-2) |
| One-at-a-time queue in memory | single writer (B2-3) or row locks (B2-4) |
| Sessions | `app_sessions` (B2-1) |
| Idempotency keys (`idemSeen`) | `app_idempotency` |
| Rate limits, action cooldowns, IP strikes/blocks, POSTs in flight | shared store: PostgreSQL unlogged tables first, Redis if load needs it |
| Background jobs (deadlines, tournaments, ticket expiry, VIP, finance clearing, payouts, integrity, backups) | one runner chosen by `pg_try_advisory_lock`; payouts already idempotent per withdrawal, keep single runner |
| Caches (`memo`, `snapshot`, Release B lookups) | per-instance with short TTL plus `LISTEN/NOTIFY` invalidation on writes |
| Uploads, owner backgrounds | object storage (S3-compatible, e.g. Cloudflare R2), served via signed or public URLs as today's checks allow |
| `ledger.key`, `ledger.head`, `finance-pending.json` | secret environment variable / finance tables (finance review) |
| Bot outbox (DM queue, ticket queue updates) | rows claimed with `UPDATE … RETURNING` so two instances never deliver twice |
| Match-room live polling every 2.5 s | server-sent events fed by `LISTEN/NOTIFY` (or Redis pub/sub at large scale) |
| Railway volume | removed; instances become stateless |

## 11. Stages, exit criteria and rollback

| Stage | Exit criteria | Rollback |
|---|---|---|
| **B2-0** prep (flag off) — **done, see section 17** | tracker + shadow verifier pass the site and money-workflow suites with 0 missed changes; importer/exporter/verifier round-trip byte-identical at 10 000 synthetic players, preview data and random data; crash tests complete-or-nothing; read-overhead gate measured (failed for proxied reads → plain reads). Moved to B2-1: split normalization with its equivalence test, shadow mode over `perf:concurrency` | nothing to roll back (no behaviour change; the shadow mode is test-only) |
| **B2-1a** dual-write (JSON primary) | on staging, then production for 1–2 weeks: verifier mismatches = 0, commit p95 < 20 ms on Railway, no new errors | switch the flag off; PostgreSQL is not read |
| **B2-1b** PostgreSQL primary | load tests on staging meet targets (section 12); restart/crash tests pass; periodic db.json export working | maintenance mode → export PostgreSQL to db.json → flag off → restart (minutes; finance unaffected) |
| **B2-2** bounded memory | memory flat under endurance test at 1 000 000 synthetic players; history pages p95 < 200 ms | per-page flag back to in-memory reads (data is in both until B2-2 drops it) |
| **B2-3** several instances, one writer | 2–3 read instances + writer on staging; no duplicate jobs; idempotency across instances | scale to 1 instance (data is already shared) |
| **B2-4** concurrent writers | concurrency suite at 4+ instances, 0 integrity issues; deadlock/retry rates low | route all actions back to the single writer |

## 12. Testing plan

- **Equivalence:** split normalization vs old `normalizeDb` on random and preview databases.
- **Tracker:** unit tests for every mutation form used in the code (property set/delete at any
  depth, array push/splice/sort/index set/length, array replacement, `Object.assign`, nested
  object replacement); shadow verifier enabled for the whole existing suite (site smoke 191
  pages / 29 flows, money workflows, Xsolla, economy, finance PG, concurrency, recovery).
- **Round trip:** import → export → deep-equal at 1 000 / 10 000 / 100 000 synthetic players and
  on the preview data; finance checks unchanged.
- **Concurrency:** the 12 Release B scenarios against the PostgreSQL store; plus direct database
  tests that each constraint in section 6 refuses a forced duplicate.
- **Failure:** kill -9 during commit (memory vs database never diverge; confirmed actions
  present), PostgreSQL restart mid-load, network blackhole (lost answer → receipt), statement
  timeout, disk-full on the database, finance commit refused inside the shared transaction.
- **Load (staging only, never production):** `perf:load` with a `--store pg` option at 10 000,
  100 000 and 1 000 000 synthetic registered players (1 000 000 generated in SQL), browse /
  mixed / realistic mixes, ramp to failure, spike 1 000, 24-hour soak; record actions/s, p50/p95/p99,
  commit latency, PostgreSQL CPU/IO/connections, replication lag (B2-3).
- **Targets (estimates to be confirmed by those tests):** B2-1 at 10 000 registered:
  ≥ 100 completed actions/s on one instance (today 1–1.5); page p95 not worse than Release B;
  0 integrity issues; 0 lost confirmed actions.
- **Rehearsals:** full migration and full rollback on staging, timed, before production.

## 13. Risks

| Risk | Mitigation |
|---|---|
| Tracker misses a mutation → data silently not saved | shadow verifier in every test run and sampled on staging; exit criterion "0 mismatches" before PostgreSQL becomes primary |
| Proxy overhead slows pages | B2-0 performance gate; unproxied read views; SQL for the heavy reads (B2-2) |
| jsonb reorders object keys → visible order changes | audit of map-like fields; explicit sorting or `json` storage where order matters |
| Finance and app commits disagree | option A single transaction; option B reconciliation check |
| Railway network latency per round trip | batch statements into one round trip; measure on staging (local numbers are lower bounds) |
| Database outage stops actions | same behaviour as money today: actions paused with a clear message, pages served from memory in B2-1; managed backups/PITR |
| Larger infrastructure cost | B2-1 needs one PostgreSQL that already exists for finance; scale up only with measured need |
| Long cut-over | import measured at 21 s for 100 000 players locally; rehearsed timing on staging |

## 14. Affected files

New (B2-0/B2-1): `lib/appStore/index.js` (load, change sets, commit, receipts),
`lib/appStore/tracker.js` (proxies, pre-images, shadow verifier), `lib/appStore/schema.js`
(append-only migrations), `lib/appStore/worker.js` (only if option B; with option A the finance
worker carries the app rows), `lib/normalize/*.js` (per-record normalizers split from
`normalizeDb`), `scripts/appstore-import.js`, `scripts/appstore-export.js`,
`scripts/appstore-verify.js`, `scripts/appstore-smoke.js`, `scripts/appstore-pg-smoke.js`,
`scripts/perf/*` (`--store pg`, SQL data generator).

Changed (B2-0/B2-1): `lib/store.js` (`loadDb`/`saveDb`/`normalizeDb`/`discardUncommitted`/
`saveSoon`), `server.js` (start-up, health, shutdown flush, backups switch, maintenance mode for
cut-over), `package.json` (scripts), `AGENTS.md`, docs. With option A only:
`lib/financeStore/index.js` and `worker.js` transport (finance review).

Changed later: B2-2 — GET pages that list history (`lib/v9html.js`, `lib/html.js`,
`lib/adminhtml.js`, `lib/staffhtml.js`, `lib/analytics*.js` for non-money parts), `lib/auth.js`
(session lookup). B2-3 — `server.js` (forwarding, job leader lock, shared rate limits,
idempotency), upload/background storage. B2-4 — action handlers in `lib/v9.js`, `server.js`,
`lib/tournaments.js`, `lib/support.js` and others, converted feature by feature.

Built in B2-0 (inactive): `lib/appStore/layout.js`, `rows.js`, `schema.js`, `pg.js`,
`tracker.js`, `migration.js`; `scripts/appstore-smoke.js`, `appstore-pg-smoke.js`,
`appstore-shadow.js`, `appstore-import.js`, `appstore-export.js`, `appstore-verify.js`,
`scripts/helpers/pgcluster.js`, `scripts/helpers/appstoreData.js`. Changed in B2-0: `lib/store.js`
(test-only shadow hook; `audit()` and `snapshotSupportTranscript()` store copies — section 18.2),
`scripts/site-smoke.js` and `scripts/workflow-smoke.js` (pass the shadow variables to the server
they start), `package.json`, `AGENTS.md`. The per-record normalizers (`lib/normalize/*.js`) and
`lib/appStore/index.js` are B2-1 work.

Not changed at any stage of this plan: `lib/finance.js`, `lib/economy.js`, `lib/cash.js`,
`lib/payments.js`, `lib/xsolla.js`, `lib/paydo.js`, `lib/journal.js`, money logic in
`lib/giftcards.js`, Token balance code (`userBalance`, `appendLedger`), the ledger seal.

## 15. Infrastructure for 10 K, 100 K and 1 M players online at once (estimates)

Measured anchors: today's single process (Release B: ~170 page views/s at 10 000 registered,
~1–1.5 actions/s); PostgreSQL in section 0 (≈ 2 ms per action commit, sub-millisecond indexed
queries up to 1 000 000 players, ~1 700–3 400 small transactions/s on this 4 vCPU machine).
Assumptions (not measured): an online player makes ≈ 0.15 requests/s and ≈ 0.012 actions/s
(one match every ~10 minutes); with PostgreSQL a page costs ~2–5 ms of app CPU; one Node process
per vCPU; 50 % headroom; Railway network adds ~0.5–2 ms per database round trip.

| Online at once | Load (estimated) | Stage needed | App | Database | Other |
|---|---|---|---|---|---|
| **10 000** | ~1 500 requests/s, ~120 actions/s | B2-1 + B2-2, then B2-3 | 1 writer + 2–4 read instances, 2–4 vCPU each | one PostgreSQL 4–8 vCPU / 16–32 GB, PgBouncer | Cloudflare caching static files; object storage |
| **100 000** | ~15 000 requests/s, ~1 200 actions/s | B2-4 | 20–40 instances | primary 16–32 vCPU / 64–128 GB + 2 read replicas; monthly partitions for notifications, events, audit | Redis for rate limits and pub/sub; server-sent events gateway |
| **1 000 000** | ~150 000 requests/s, ~12 000 actions/s | B2-4 + sharding | 200–400 instances across regions | sharded PostgreSQL (by region or player) or a distributed PostgreSQL (e.g. Citus); one 1 M-player node measured 1 700 small transactions/s here, so one primary is not enough | dedicated realtime tier for ~1 M open connections; separate finance service; needs a platform team and likely hosting beyond a single Railway project |

Registered accounts (not online): 1 000 000 registered players fit in one PostgreSQL database
(measured 2.6 GB with indexes for 1 M players, 2 M matches, 3 M notifications) once B2-2 keeps
memory bounded.

## 16. Decisions

Taken by the owner when approving B2-0:

1. **B2-0 approved — preparation only.** Schemas, tools, migration verification, rollback tests
   and documentation; the new storage is not activated.
2. **Option A is the target architecture:** application and finance commits in the same
   PostgreSQL transaction. This does *not* yet authorize changing finance code; the finance
   transport change needs its own review and approval in B2-1.
3. **One PostgreSQL database, logically separate schemas** (`app` for the website, the existing
   `fin_*` tables for money). Production database settings are not changed.
4. **Staging uses a completely isolated PostgreSQL with synthetic data only.**
5. **Permanent:** match results, financial history, staff decisions and important audit records.
   Retention for notifications, chat and temporary events is proposed in section 19; nothing is
   deleted until the owner approves it.
6. **Target: 10 000 players online at once first**, with a design that scales toward 100 000 and
   eventually 1 000 000 (section 15).

Still open (needed before B2-1):

- Approval of B2-1 itself (dual-write first, JSON stays primary), including the finance review
  of the option A transport change.
- The retention periods in section 19.
- The staging PostgreSQL to use (Railway service or other), and its size.

## 17. B2-0: what was built and measured (inactive)

Nothing below is loaded by the running site. `db.json` remains the only store; the shadow hook
in `lib/store.js` only runs with `PF_APPSTORE_SHADOW=1` outside production (tests).

### 17.1 Pieces

| Piece | File | What it does |
|---|---|---|
| Row mapping | `lib/appStore/layout.js`, `rows.js` | Which collections get their own table (users, sessions, matches, tournaments, teams, support tickets, notifications, audit log, security events), their indexed columns, child tables (match events, match chat, ticket messages), join tables (match players, tournament players). Everything else is kept whole: other lists with ids in `app.records`, settings and other keys in `app.meta`. Each row keeps its exact JSON text (`json`, not `jsonb`, so key order survives) plus its list position. Money-owned keys (`ledger`, `finance`, `giftCards`, `settings.finance`, `settings.countries`) are never stored here. |
| Schema | `lib/appStore/schema.js` | Migration 1 (append-only, fingerprinted; a changed migration is refused): 20 tables, all in the `app` schema, plus `app.commits` (receipts) and `app.imports`. Uniqueness rules are *not* constraints yet — `invariants()` reports existing violations first (B2-1). |
| Commit | `lib/appStore/pg.js` | One change set → one transaction: advisory lock (`726254010101`, separate from finance's `727001`), batched multi-row upserts, child/join rows replaced per parent, receipt row in the same transaction. |
| Change tracker | `lib/appStore/tracker.js` | Proxies mark which records an action changed; pre-images undo a failed action in place; aliases (objects shared between records) are reported. |
| Shadow verifier | `tracker.snapshot/verify`, hook in `lib/store.js`, `scripts/appstore-shadow.js` | On every save of a test server: full structural diff vs. the tracker's marks; any change the tracker missed fails the run. |
| Tools | `scripts/appstore-import.js`, `appstore-export.js`, `appstore-verify.js` (`lib/appStore/migration.js`) | Import a **copy** into an **empty** staging schema (`--staging` required; refuses production, the live `db.json`, a database holding finance rows, reserved keys). Export writes only to a new file; it is a recovery file only with `--finance-from` (without it, the file holds application data only, with no money records). Verify compares counts and fingerprints per table, recomputes every derived column, rebuilds the file byte for byte, and (`--invariants`) lists rule violations. |

### 17.2 Tests (all synthetic data; `npm run test:appstore`, `test:appstorepg`, `test:appstore:shadow`)

| Proof | Result |
|---|---|
| Import → export preserves every record, byte for byte | preview data (669 rows), 10 000 synthetic players (100 669 rows, import 3.4–3.9 s, export 0.8–1.1 s), 8 random databases with awkward values (unicode, empty and nested lists, nulls, huge numbers, odd keys) on real PostgreSQL 16; plus 2 000 players and 40 random databases through the row mapping alone |
| Verifier catches damage | a changed row, a deleted row and a stale derived column are all reported |
| Refused imports change nothing | non-empty schema, reserved keys, finance rows present, `NODE_ENV=production`, the live file: 0 rows and 0 receipts written |
| Failed commit keeps nothing | a commit with one bad row keeps none of its valid rows; a 30 ms statement timeout during a 10 000-player import leaves 0 rows |
| Crash: importer killed (`SIGKILL`) at random moments | 4 rounds: complete-with-receipt or nothing, never partial |
| Crash: PostgreSQL stopped with `-m immediate` mid-commit, then crash recovery | 3 rounds: nothing kept; plus a crash right after COMMIT: the import is complete and exact (durability) |
| Lost answer | the receipt says whether a commit happened |
| Finance coexistence | the finance store's own migrations and the app migrations run in either order; `fin_*` tables untouched; locks independent |
| Rollback rehearsal | an exported file starts the real website (`/login`, `/dashboard`, `/admin` all 200) and the integrity check is clean |
| Tracker | 16 mutation cases (set/delete at any depth; push, unshift, splice, reverse, sort, fill, copyWithin inside a record; `Object.assign` and spread; enumerable `defineProperty`; records added, removed, replaced and moved; lists replaced by `filter`; settings and top-level keys; records reached through `find`/`filter`) mark the right records, leave no proxy inside the stored data, and rollback restores app data exactly |
| Shadow verifier over the real site | `site-smoke` (191 pages, 29 flows): 132 saves checked, 0 missed; `workflow-smoke` (17 money workflows): 42 saves checked, 0 missed |

### 17.3 Read overhead (the performance gate) — measured

| | Plain objects | Through the tracker |
|---|---|---|
| Full scan of 10 000 players + 10 000 matches | 1.5–2.5 ms | 75–85 ms (30–55×) |
| Profile page, 10 000 players | 16 ms | 245 ms |
| Matches page | 2.6 ms | 16 ms |
| History page | 4.6 ms | 7.7 ms |
| Dashboard / leaderboard | 0.9 / 0.2 ms | 0.9 / 0.2 ms |

Proxied reads fail the 10 % gate, so B2-1 uses **tracked writes, plain reads** (section 4).

### 17.4 Fixed in B2-0 because the shadow verifier found them

- `audit()` stored the live `before`/`after`/`meta` objects, so an audit entry changed whenever
  the record it described changed later (and the two shared one object). It now stores copies.
- `snapshotSupportTranscript()` had the same problem with action data. It now stores copies.

### 17.5 Must be fixed before B2-1 is switched on

- **Done (October 2026):** `requireUser` in `server.js` used to write `platformMaintenance` (the
  live `settings.maintenance` object, so shared with every visiting player), `balanceCents` and
  four unread counts into the stored player record on every request. They are now per-request,
  non-enumerable values (`requestOnly`, like `user._db`), `platformMaintenance` is a copy, and
  `normalizeDb` removes copies older versions saved (`store.REQUEST_ONLY_USER_FIELDS`). The shadow
  run no longer allows any shared object; `site-smoke` checks that no record stores these values.
- Moved to B2-1 from the original B2-0 list: splitting `normalizeDb` into per-record normalizers
  (with its equivalence test), and the shadow mode over `perf:concurrency` (at 2 000 synthetic
  players a full shadow diff per save is too slow for that harness's time limits).

## 18. Where change tracking can miss nested changes

The tracker sees every write made **through** its proxies. These are the ways a change can bypass
them. Each one has a test in `scripts/appstore-smoke.js` showing the **shadow verifier catches
it**, and the shadow run over the site and money workflows found **0** cases in today's code.

| # | Blind spot | Example | Guard |
|---|---|---|---|
| a | A raw reference kept from before an object was added to the database, written to after that save | `const n = {…}; db.notifications.push(n); saveDb(db); n.read = true;` | shadow verifier; B2-1 rule: re-read records from `db` after a save |
| b | An object shared by two records, changed through one of them | the same object stored in two players; written through player A, player B is never marked | the tracker reports every shared object (`aliases()`); the shadow run fails on any alias except the known `platformMaintenance` one (17.5) |
| c | Money-owned data (`ledger`, `finance`, `giftCards`, `settings.finance`, `settings.countries`) | any Token or cash change | by design: the finance store commits these; the app store never stores them |
| d | `Object.getOwnPropertyDescriptor(record, key).value` hands out the raw object | a write through that value | not used anywhere in the site (searched); shadow verifier |
| e | `structuredClone(record)` of a tracked record throws | cloning a record for a pre-image or copy | not used on records today; B2-1 code clones `unwrap(record)` |
| f | Date, Map, Set or class instances changed in place | `record.at = new Date(); record.at.setTime(…)` | JSON never reads these back as objects, so the site does not use them; shadow verifier |
| g | Non-enumerable properties | per-request helpers such as `user._db` | ignored on purpose: they are never saved today either |
| h | Rollback covers app data only | a failed request that already changed money data | money is undone by the finance store's own rollback, as today |

Reads that skip the tracker (plain reads, 17.3) are safe only while those code paths never write.
B2-1 keeps the shadow verifier on for every test suite and, sampled, on staging, so a GET handler
that starts writing — or any of the cases above — fails a test before it can lose data.

## 19. Data retention proposal (nothing is deleted)

**Permanent, as decided:** match results (every finished match and its result events),
financial history (ledger, finance journal, payments, withdrawals, gift cards — owned by the
finance store), staff decisions (dispute, match, ban and role decisions with their reasons) and
the important audit records (staff and owner actions, security settings, finance changes).

**Proposed periods** for the rest. These are proposals for the owner; no data is removed until
they are approved, and removal would be a separate, tested change that archives before deleting.

| Data | Proposal | Why |
|---|---|---|
| Read notifications | 90 days | players rarely scroll back further; the largest growing list |
| Unread notifications | 180 days | a player away for months still sees what happened |
| Match chat of settled matches | 180 days, then removed (the result, events and staff decisions stay) | disputes and reports are raised within days; kept longer if a match was disputed or reported (until the case is closed + 180 days) |
| Support ticket messages | 1 year after the ticket closes | ticket outcome and staff actions stay permanently in the audit log |
| Temporary events: bot outbox and DM queue entries, rematch/double offers, expired invites, expired sessions | 30 days after they finish or expire | they only matter while active |
| Security events (blocked requests, strikes) | 1 year; blocks and bans themselves stay while active | enough for abuse patterns and appeals |
| Routine audit entries that are not staff decisions (e.g. automatic ticks) | 1 year | staff and owner decisions are permanent (above) |

At 10 000 online players this keeps the growing tables (notifications, chat, events) to a few
months of data, which decides partition sizes in B2-2 (monthly partitions, dropped whole when
past retention).
