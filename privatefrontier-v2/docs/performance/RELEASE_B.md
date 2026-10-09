# TokenBlox Release B — performance, scalability and reliability

Status: Release B pull request. Nothing here is deployed or merged without the owner's approval.

Every number below is labelled **measured** (taken on this machine with the scripts in
`scripts/perf/`) or **estimated** (a model built from measured unit costs). No benchmark number
was invented. All measurements used throwaway copies of the server and synthetic data; production,
its database and real money were never touched, and Discord, Roblox, Bloxlink and payment
providers were never called (none is configured in the test copies).

Test machine: 4 vCPU, 15 GB RAM, Node 22, Linux. TokenBlox runs as **one Node.js process**, so it
uses **one CPU core** for request handling whatever the machine has. A Railway instance behaves the
same way: more vCPUs do not make one TokenBlox process faster.

## Summary

**Measured, main → Release B (same machine, same synthetic data):**

- Page views at 10 000 players: **17–55 → 149–173 requests/s**; timeouts at 200 users at once
  7.4 % → 1.7 %. At 1 000 players: 359–407 → 589–618 requests/s.
- Realistic players at 2 000 registered: completed player actions **1.2–3.1/s → 4.8–7.8/s**;
  at 100 players at once 12.7 % of requests timed out on main, 0.02 % on Release B.
- Realistic players at 10 000 registered: main stopped answering (65–100 % timeouts from 100
  players at once); Release B keeps answering pages up to 1 500 at once (p50 0.3–0.4 s), but
  actions are limited to ~1–1.5/s and the rest are refused with a quick "busy".
- Overload behaviour: instead of hanging for 30 s, extra actions get an immediate "busy, try
  again"; queued actions of players who left are skipped; a deploy (SIGTERM) now answers every
  player and saves every confirmed action (before: 141 of 150 got "connection reset").
- Correctness: 12 concurrency scenarios (simultaneous joins, Ready, results, cancels, staff
  decisions, ticket claims, tournament places, duplicate submits) and 4 crash/restart tests pass;
  the integrity checker finds nothing afterwards.
- Phones and tablets: 49 page/device problems → 0 (top bar at 360 px, match room and Matches
  filters at iPad width, staff actions, small text, touch areas).

**The limit that remains (measured):** every player action saves the whole database file, one at
a time. At 10 000 registered players a save takes 0.55–0.9 s, so the site can do about one action
per second whatever the hardware; around 150 000–200 000 players the file cannot be written at
all. Section 6 proposes how to remove this (needs your approval); section 8 estimates what
1 000 → 1 000 000 players need.


## 1. How TokenBlox works today (what limits it)

- **All data lives in one JSON file** (`data/db.json`), loaded once into memory (`loadDb`).
  Every change is saved by `saveDb()`, which re-checks the whole database (`normalizeDb`), turns
  the **whole** database into one JSON string, writes it to a temporary file, `fsync`s it and
  renames it. The cost of one save grows with the total data (players, matches, ledger,
  notifications), not with the size of the change.
- **Player actions run one at a time** (`security.serialize` in `frontDoor`). That is what makes
  the data consistent today (no two actions can interleave), and it is also why the save cost is
  the ceiling for actions per second: while one action saves, every other action waits, and while
  a save runs, the process cannot answer page views either (the save is synchronous).
- **Page views do not wait for the queue**, but they share the same single CPU core.
- **Money**: the finance journal can additionally be committed to PostgreSQL first
  (`lib/financeStore`, `FINANCE_DATABASE_URL`); everything else is only in the JSON file.
- **Background jobs** (`setInterval` in `server.js`): match deadlines, tournaments, tickets,
  VIP renewals, finance clearing (every 5 s), payouts (every 60 s), integrity check (every 5 min),
  backups (hourly), health checks (every minute). They run inside the same process.

## 2. Bottlenecks found (and what was done)

| # | Finding (measured) | Severity | Fixed in Release B? |
|---|---|---|---|
| 1 | The integrity check (every 5 min) recomputed every player's balance by scanning the whole ledger once per player: **10.2 s frozen at 10 000 players** (it grows with players × ledger entries). | Critical | Yes: one pass over the ledger (`balanceOf`), same checks, same result. |
| 2 | Every request scanned the whole ledger (header balance), all notifications (bell, twice) and all matches (sidebar live matches); the sign-in check scanned every session and every player. | Critical | Yes: per-player lookups in `lib/store.js`. |
| 3 | Leaderboard and player search looked each player up with a scan of all players: O(players²). | High | Yes (`userById`). |
| 4 | Profile, match history, Matches page, recent opponents and notifications pages scanned every match / notification on the site. | High | Yes (`matchesOf`, `openMatches`, `notificationsOf`). |
| 5 | The match room's live poll (every 2.5 s per viewer) scanned every notification on the site and saved the whole database whenever it marked one read. | High | Yes: per-player lookup; read marks are batched (see 7). |
| 6 | `useRobloxName` ran the bad-word filter on every player's name on every save (~150 ms per save at 10 000 players). | Medium | Yes: skipped when nothing would change (same result). |
| 7 | Plain page views saved the whole database for things nobody waits for (notification read marks, "last seen"). | High | Yes: `saveSoon()` writes them within 10 s in one save, through the same one-at-a-time queue (a graceful stop writes them at once). A new sign-in address is still saved at once (security checks use it). |
| 8 | db.json was written indented (`JSON.stringify(data, null, 2)`): ~35% bigger, slower, and at ~100 000 synthetic players the string was **too long for V8 to create at all** (save failed). | Critical | Partly: written compact (about half the time). The limit itself moves to roughly 200 000 players of this data shape; only the storage change in section 6 removes it. |
| 9 | Home page totals and leaderboards were rebuilt after every save; under a stream of actions that is almost every view. | Medium | Yes: `snapshot()` — exact while idle, rebuilt at most every 15 s while busy. |
| 10 | The DM outbox for TokenBlox Bot scanned every notification ever written on every bot poll. | Medium | Yes: reads only the last 30 minutes from the end. |
| 11 | No graceful shutdown: on a Railway deploy/restart (SIGTERM) the process died at once; requests in progress got no answer and buffered security events were lost. | High | Yes: `shutdown()` finishes running requests and queued actions, writes pending marks/events, exits; `SHUTDOWN_GRACE_MS` (default 20 s). |
| 12 | Discord → website support messages were **lost** whenever the website was restarting or busy (the bot did not retry), and a retry would have stored them twice. | High | Yes: the bot retries (6 tries, ~1 minute) and sends the Discord message id; the website stores each Discord message once. |
| 13 | `logo.png` (1254 × 1254, **978 KB**) is loaded on every page although it is never shown larger than 80 px. | Medium (mobile) | Yes: pages use `logo-256.png` (**71 KB**, visually identical at display size). |
| 14 | `styles.css` (431 KB) and `app.js` (59 KB) were cached for 5 minutes with no validator, so browsers re-downloaded them in full; the server never compressed them (Cloudflare does on tokenblox.site, Railway direct traffic did not). | Medium | Yes: versioned (`?v=`) files are cached for a year, every static answer has an ETag (304 when unchanged), text files are served gzipped (82 KB / 18 KB). |
| 15 | No alerting on slow pages, a growing action queue or slow saves. | Medium | Yes: alerts (once per 15 min) `slow_pages`, `action_backlog`, `slow_saves`; internal `/healthz` shows save times, slow routes, memory, queue. |
| 16 | **Every save writes the whole database** (finding 8 is a symptom). This is the real ceiling for actions per second and for the number of registered players. | Critical | **No — needs the storage change in section 6 (owner approval).** |
| 17 | The one-at-a-time lock lets the next action start after 20 s even if the slow one is still running (`serialize` timeout), so two actions can then overlap. | Medium | Not changed (changing request serialization needs approval); see section 6. |
| 18 | Notifications, the audit log and match chat/event logs are never pruned, so the file (and every save) keeps growing. | Medium | Not changed (deleting data is the owner's decision); proposal in section 6. |
| 19 | The ratings rebuild that runs once on old data (`progression.rebuild`) is O(players × matches). | Low (one-off) | Not changed (already ran in production). |
| 20 | **The one-at-a-time action queue starved the server.** Queued actions were chained promise to promise, so a long queue ran back to back without ever letting Node read new requests or answer page views: under a burst of 600 actions, page views and even the request bodies of queued actions waited (408 body timeouts) until the whole queue had drained. | High | Yes: `serialize` lets Node handle waiting I/O between two queued actions (`setImmediate`). Same order, still one at a time. |
| 21 | **The queue limit (300) could be overrun.** An action was counted only once its body had been read, so a burst arriving at the same moment was admitted far past the limit (600 admitted, 0 refused) and then timed out instead of getting a quick "busy, try again" (503). | High | Yes: an action counts as soon as it is admitted (`postsAdmitted`); over the limit it gets 503 at once. Player actions are also refused at once when the wait already queued (actions waiting × recent time per action) would pass 25 s (`POST_WAIT_MAX_MS`), because 300 queued actions at 0.2 s each is already a minute — longer than browsers and Cloudflare wait. Bot and payment calls keep only the count limit. |
| 22 | **Abandoned actions still ran.** When a player gave up waiting (closed the tab, timeout), their queued action still ran later, possibly long after they had retried — an action the player believes failed then happens anyway. | Medium | Yes: a queued action whose player has already disconnected is skipped (counted as `abandoned` on `/healthz`). An action already running is never interrupted. |
| 23 | The test tools could leave a server running when a test failed. | Low (tests only) | Yes: the harness stops its server when the test exits. |
| 24 | **New connections waited behind the action queue.** Node takes in one new connection per turn of its event loop, and while actions are queued every turn also runs one action. Measured with 150 players acting at once: the system's connection queue held ~140 connections and Node took in one per ~170 ms action, so a visitor opening a page on a new connection waited for the whole action queue, although page views are not supposed to wait for it. Reproduced with a plain Node server (not TokenBlox code). | High | Yes: before each queued action the server takes extra event-loop turns as long as each brings a new connection in (at most 64; two quick turns when nobody waits). Measured: all 150 connections taken in at once (connection queue 0). Test in `releaseb-smoke.js`. |
| 25 | **A graceful stop reset most waiting players.** Node's `server.close()` resets connections not yet taken in, and also accepted connections whose request was not read yet; with finding 24 that was almost everyone: 141 of 150 players acting during a stop got "connection reset" and no answer. | High | Yes: on SIGTERM the server keeps listening until it has been quiet for 250 ms (nothing running or queued, no new connection; at most half the grace period), then stops listening without dropping open connections; actions that could not finish before the deadline are refused at once with 503. Measured: 150 players during a stop → 104 carried out and saved, 46 told "busy, try again", **0 resets**, exit code 0. |

## 3. What changed (files)

| File | Why |
|---|---|
| `lib/store.js` | Per-player lookups (`userById`, `balanceOf`, `notificationsOf`, `matchesOf`, `sessionByHash`, `openMatches`), `snapshot()`, fingerprinted `statsIndex`, `saveSoon()` / `flushSaveSoon()`, save timings, compact db.json. `userStats`/`streakOf` use `userById`. |
| `lib/auth.js` | `findSession` uses the session lookup (same rules, same result). |
| `server.js` | `requireUser` uses the lookups and `saveSoon`; bot DM outbox reads only recent notifications; bot support messages are stored once per Discord message id; action queue admission (counted on arrival, time-based limit, abandoned actions skipped); graceful shutdown that answers everyone; per-route timings, new health alerts, more internal `/healthz` detail; static files: year-long cache for versioned files, ETag/304, gzip, `logo-256.png`. |
| `lib/security.js` | Integrity check: negative balances from running totals (one ledger pass); the action queue yields to waiting network work and takes in waiting connections between actions (`handleWaitingIo`). |
| `lib/v9.js` | Read marks via the per-player lookup and `saveSoon`; `/guide/dismiss`. |
| `lib/v9html.js`, `lib/html.js` | Pages use the lookups; leaderboard and home totals use `snapshot()`; the home page shows the getting-started guide; small logo. |
| `lib/connections.js` | `useRobloxName` returns early when nothing would change. |
| `lib/moderation.js`, `lib/adminhtml.js` | Balances shown to staff use `balanceOf`. |
| `lib/guide.js` (new) | Getting-started checklist for new players. |
| `public/styles.css`, `public/app.js` | Guide styles; `/guide/dismiss` allowed before Roblox is linked. |
| `public/brand/logo-256.png` (new) | 256 px logo. |
| `privatefrontier-bot/src/index.js` | Support message relay retries and sends the Discord message id. |
| `scripts/perf/*` (new) | Synthetic data, load/spike/endurance tool, concurrency test, recovery test, mobile check, save-cost probe. |
| `scripts/releaseb-smoke.js` (new) | Every lookup equals the full scan it replaces (also right after changes); added to `npm run verify`. |
| `scripts/site-smoke.js` | Static caching, small logo, guide, retried bot message stored once. |

Not touched: payment, withdrawal, finance, Xsolla and money-handling code (`lib/finance.js`,
`lib/economy.js`, `lib/cash.js`, `lib/payments.js`, `lib/xsolla.js`, `lib/paydo.js`,
`lib/financeStore/`, `userBalance`, `appendLedger`), authentication rules, security limits and the
visual style.

## 4. How to run the tests again

All of them create a throwaway folder in the system temp directory, start the real server there on
synthetic data and delete it afterwards. They never read or write `data/db.json`, never call
Discord, Roblox, Bloxlink or a payment provider, and only play free matches (no Tokens move).
**Never point them at production.**

```bash
cd privatefrontier-v2
npm run verify                                   # everything, including test:releaseb
npm run perf:load -- --users 10000 --ramp 10,50,200 --seconds 30 --mix browse   # browse|actions|mixed
npm run perf:load -- --users 2000 --vus 300 --think 3000 --seconds 600 --mix mixed --series 10   # endurance
npm run perf:load -- --users 2000 --vus 10 --seconds 20 --spike 1000            # spike
npm run perf:load -- --users 10000 --ramp 100,300,600 --seconds 90 --mix realistic  # real players
npm run perf:load -- --app ../other-checkout/privatefrontier-v2 ...            # before/after
npm run perf:concurrency -- --users 3000 --burst 600
npm run perf:recovery -- --users 3000
npm run perf:mobile                                 # needs playwright-core + Chromium
node scripts/perf/save-cost.js <db.json> 3         # cost of one save for a given data file
node scripts/perf/synth.js . 100000 /tmp/db.json    # just build synthetic data
```

`--prof DIR` on `perf:load` writes a CPU profile of the server.

## 5. Can TokenBlox run on more than one Railway instance? (not today)

Adding Railway replicas does **not** help today and would break data. What stops it:

| Shared state that lives inside one process | What would go wrong with 2+ instances |
|---|---|
| The whole database in memory (`liveDb`) plus one JSON file on a Railway volume | A volume attaches to one service instance. Two processes with their own copy would overwrite each other's saves (lost matches, results, tickets, Token entries). |
| The one-at-a-time action lock (`security.serialize`) | Only orders actions inside one process; two instances could both let a player join the same last place, settle a match twice or claim a ticket twice. |
| Background jobs (`setInterval`: deadlines, tournaments, ticket expiry, VIP renewals, finance clearing, **payouts**, integrity, backups) | Every instance runs them: duplicate notifications, double deadline handling, two payout runners (the payout code is idempotent per withdrawal, but it was never designed for two runners). |
| Duplicate-submit keys (`idemSeen`), action cooldowns, rate limits, IP strikes/blocks, POSTs in flight, the PayDo/Xsolla "invoice being created" guard, the bot online marker | Per process only: limits would multiply by the number of instances and a double click could run on two instances. |
| Sessions | Stored in db.json (hashed), so only one instance can see a new session. |

Safe today: **one instance**, scaled **vertically** for memory (the database is held in RAM; the
process needs roughly 3–4 × the db.json size at peak — measured 3.3 GB RSS for a 370 MB file).
More vCPUs do not help a single Node process.

## 6. Proposal for large scale (needs your approval — not implemented)

The measured ceiling (section 8) is the whole-file save. Optimising it further inside the
single-file design gives at best small factors; reaching tens of thousands of online players needs
the data to live in a database that writes only what changed. Proposed in stages, each one
shippable and reversible, money code untouched until stage C:

**Stage 0 — group commit (small, keeps the single file; needs approval because it changes how
actions are confirmed).** Today every action saves the whole file before it answers, so actions
per second ≈ 1 ÷ save time. With group commit the queue keeps running actions one at a time
exactly as now, but saves once for all actions that finished during the previous save, and answers
each player only after that save is on disk ("confirmed means saved" stays true). Effect
(estimated from the measured save times): with saves of 0.8 s at 10 000 players, up to ~10–30
actions share one save instead of 1, so actions/s rises roughly 5–20× when busy, and nothing
changes when idle. Costs: an action answers up to one save later (≤ ~1 s at 10 000 players);
an action that throws must not leave half-made changes in the shared batch (the existing
`discardUncommitted` covers the request, but it would need to discard only that request's
changes — the main risk); and a crash loses the unconfirmed batch (players were not told it
succeeded, so nothing confirmed is lost). It buys time; it does not remove the whole-file ceiling.

**Stage A — data retention (small, owner decision only).** Keep notifications for 90 days (or
the newest 200 per player), audit log and security events for 1 year in the file (older rows
exported to a compressed archive file), match chat/events of settled matches older than 90 days
moved to an archive. Effect (estimated): db.json stops growing with time; save time grows only
with players and recent activity.

**Stage B — move non-money data to PostgreSQL (the main change).** PostgreSQL is already used and
tested for the finance journal (`lib/financeStore`). Move players, sessions, matches (with chat and
events), tournaments, tickets, notifications and audit into tables with indexes, and write
**only the rows a request changed**, inside one transaction per request:
- Consistency without the global lock: row locks (`SELECT … FOR UPDATE` on the match being joined
  or reported, the ticket being claimed), unique constraints (one report per captain per match,
  one entry per player per tournament, one claim per ticket) and idempotency keys in a table.
- Reads: the per-player lookups added in Release B map one-to-one onto indexed queries.
- Leaderboards/home totals: materialized views refreshed every 15–60 s (same freshness as now).
- Background jobs: one runner chosen with a PostgreSQL advisory lock (`pg_try_advisory_lock`), so
  extra instances never run them twice.
- Rate limits, cooldowns, duplicate-submit keys, IP blocks: a small shared store (PostgreSQL
  tables to start; Redis if the load needs it).
- Migration: dual-write period (JSON file + tables) with a nightly comparison, then tables become
  the source of truth; the JSON file stays as a backup/export format. Rollback = switch back to the
  file during the dual-write period.

**Stage C — money on the same database.** The Token ledger and the finance journal are already
sealed and mirrored in PostgreSQL; make PostgreSQL the only writer for them, with the existing seal
and integrity checks unchanged. Needs its own review because it touches money code.

**Stage D — horizontal scale.** With A–C, run 2+ stateless Railway instances behind Railway's
load balancer, Cloudflare in front (static files cached at the edge), Railway's managed
PostgreSQL with connection pooling (PgBouncer), one job runner by advisory lock. Match-room live
updates move from 2.5 s polling to a cheaper "has anything changed since X" check or server-sent
events.

Effort (estimated): A ~1–2 days; B ~2–4 weeks including the dual-write period and tests; C ~1–2
weeks with a finance review; D ~1 week. Risks: B changes how every request reads and writes data,
so it needs the full test suite, the concurrency/recovery tests in `scripts/perf/` and a staging
soak before production; C must keep every money invariant and audit trail.

## 7. Measured results

All numbers in this section are **measured** on the test machine (4 vCPU, 15 GB RAM, Node 22)
with the scripts in `scripts/perf/`, against throwaway copies with synthetic players (each with a
linked Roblox account, a hashed session, one ledger entry, three notifications and two finished
matches, on top of the preview data). "Main" is `origin/main` at b22720c, run with the same
scripts and the same synthetic data (`--app`). Load generator and server share the machine, so
absolute numbers are lower than on a dedicated server; the comparisons are like for like.

### 7.1 Cost of one database save (every player action pays this once)

| Data | db.json | normalize | to JSON text | to bytes | write + fsync | whole `saveDb` |
|---|---|---|---|---|---|---|
| 1 000 players | 4 MB | 7–12 ms | 31–49 ms | — | — | **68–82 ms** |
| 10 000 players | 37 MB | 43–117 ms | 259–303 ms | 70–128 ms | 84–226 ms | **543–890 ms** |
| 100 000 players | 370 MB | — | — | — | — | **~12 s** (RSS 3.3 GB); with the old indented format the save **failed** ("Invalid string length") |

There is no cheap win left inside the whole-file design: turning 37 MB into text and writing it
is the cost. Only writing less (section 6) changes this.

### 7.2 Concurrency correctness (`npm run perf:concurrency -- --users 3000 --burst 600`)

All 12 checks pass on Release B:

| Scenario | Result |
|---|---|
| A. 600 players create a match at the same instant | 122 created, 478 told "busy, try again" at once (503); **0 timeouts, 0 actions carried out for a player who had given up**, every confirmed match saved exactly once; p95 answer 17 s. On a second try: 147 more created. (Before the queue fixes: 209 of 600 got no answer after 60 s and 207 queued actions ran after their player had gone.) |
| B. 50 players join the same match | exactly 2 players in the match |
| C. Both players press Ready at the same moment, 100 matches | every match is either started with both presses accepted or waiting with exactly the accepted presses marked |
| D. Conflicting results at the same moment, 30 matches | 30 disputed, never settled, one report per captain |
| E. 60 matches finish at once + 200 leaderboard views | 59 settled exactly once, ratings moved once per match, all 200 views answered |
| F. Cancel vote and result report at the same moment, 10 matches | never both cancelled and settled |
| G. One form sent 5 times at once | 1 match, all 5 get the same answer |
| H. Two staff decide the same dispute at once, 15 matches | exactly one staff decision per match |
| I. 40 tickets at once, two staff claim each at once | 40 tickets; each claimed ticket has exactly one claimer |
| J. 60 players register for a tournament with 16 places | 16 registered, nobody twice |
| K. Two tabs change the same display name at once | one valid result |
| Whole database afterwards | 1v1 matches never have more than two players, winners played, **integrity checker: 0 issues**, graceful exit 0 |

### 7.3 Restart and crash recovery (`npm run perf:recovery -- --users 3000`)

| Test | Result |
|---|---|
| SIGTERM (Railway deploy) while 150 players create matches | **every player got an answer**: 104 carried out and saved, 46 told "busy, try again" because they could not finish before the deadline; 0 connection resets, 0 actions done without an answer, exit code 0. (Before Release B: the process died at once. Before finding 25: 141 of 150 got "connection reset".) |
| SIGKILL at random moments during saves, 3 rounds (after 4, 7 and 2 confirmed actions) | db.json always complete and valid, every confirmed action present, integrity checker clean |
| 300 requests while the server is down, then 300 right after start | refused at once while down (no hanging); all 300 served after start (start-up ~0.25–0.45 s at 3 000 players) |
| db.json unreadable at start-up | restored from the newest backup (all players and matches back), the broken file kept for inspection |

### 7.4 Phones, tablets and browsers (`npm run perf:mobile`)

Chromium with device emulation (iPhone 13 390 px, small Android 360 px, iPad 820 px, laptop
1280 px), 18 player pages (match room and tournament page included) and 7 staff pages, 100
page/device combinations. Checks: nothing scrolls sideways or sticks out, buttons at least 32 px
tall on touch screens, text at least 11 px.

| | Before (main + Release B server changes) | After |
|---|---|---|
| Page/device combinations with a problem | **49** (some only because of the letters drawn inside the Token coin icon, which the check now ignores as icons) | **0** |
| Small Android (360 px): top bar pushed the menu button off the screen | every page | fixed (tighter gaps under 400 px, nothing hidden) |
| iPad (820 px): the match room was wider than the screen (prize, match ID and "They won" cut off) | yes | fixed (`.mr-main` column sized to its box) |
| iPad: Matches filters — "Save & apply" and "Reset" off screen | yes | fixed (filter rows wrap) |
| Staff quick actions off screen at 360 px | every staff page | fixed (wrap) |
| Text under 12 px (shop countdown, "-20% TODAY", "MOST EARNED" at 8 px) | yes | 12 px |
| Small touch targets (Copy, Clear, tabs: 18–30 px) | yes | invisible touch area enlarged on touch screens only; looks the same |

Only Chromium is installed here, so Safari (WebKit) and Firefox were not run; the fixes use
plain CSS that all current browsers support (`@container` is supported by Safari 16+ and is
already used by the site).

Page weight on a slow mobile connection (150 ms latency, 1.6 Mbit/s, CPU slowed 4×), measured:

| | Transferred | First paint | Load |
|---|---|---|---|
| First visit (home) | 257 KB | 1.5 s | 1.8 s |
| Next page (Matches) | 53 KB | 0.3 s | 0.56 s |
| Repeat visit (home) | 52 KB | 0.3 s | 0.48 s |

The stylesheet (431 KB, 82 KB gzipped), `app.js` and the font are downloaded once and then
answered from the browser cache (versioned, one year) or with 304; the 978 KB logo is no longer
loaded by pages (71 KB version).

### 7.5 Load tests before and after (`npm run perf:load`)

Each step runs for 30 s (90 s for the realistic mix) with that many simulated players acting at
the same moment, each loop as a different synthetic player. "No answer in 30 s" counts requests
the player gave up on; "Busy 503" counts actions refused at once because the action queue was
full (the player sees "TokenBlox is busy. Try again in a moment."); "Other 4xx/429" are mostly
follow-on refusals (a player whose join was refused cannot press Ready) and per-player limits.
The server's CPU column is one Node process (100 % = one core).

**Page views only, 1 000 players** (earlier run, before the queue fixes, which do not affect page views):

| Run | Users at once | req/s | p50 ms | p95 ms | p99 ms | No answer in 30 s | Busy 503 | Other 4xx/429 | CPU | RSS MB |
|---|---|---|---|---|---|---|---|---|---|---|
| Main | 10 | 359 | 24 | 49 | 70 | 0 (0.0 %) | 0 | 0 | 103 % | 188 |
| Main | 50 | 384 | 120 | 172 | 300 | 0 (0.0 %) | 0 | 0 | 99 % | 207 |
| Main | 200 | 407 | 289 | 430 | 4446 | 37 (0.3 %) | 0 | 0 | 99 % | 227 |
| Release B | 10 | 604 | 15 | 29 | 38 | 0 (0.0 %) | 0 | 0 | 106 % | 192 |
| Release B | 50 | 589 | 78 | 118 | 163 | 0 (0.0 %) | 0 | 0 | 99 % | 232 |
| Release B | 200 | 618 | 225 | 361 | 466 | 1 (0.0 %) | 0 | 0 | 98 % | 271 |

**Page views only, 10 000 players:**

| Run | Users at once | req/s | p50 ms | p95 ms | p99 ms | No answer in 30 s | Busy 503 | Other 4xx/429 | CPU | RSS MB |
|---|---|---|---|---|---|---|---|---|---|---|
| Main | 10 | 17 | 199 | 450 | 19259 | 0 (0.0 %) | 0 | 0 | 103 % | 311 |
| Main | 50 | 48 | 809 | 1173 | 13522 | 0 (0.0 %) | 0 | 0 | 98 % | 288 |
| Main | 200 | 55 | 1247 | 30015 | 30018 | 127 (7.4 %) | 0 | 0 | 99 % | 289 |
| Release B | 10 | 149 | 59 | 120 | 179 | 0 (0.0 %) | 0 | 0 | 104 % | 371 |
| Release B | 50 | 171 | 279 | 373 | 612 | 0 (0.0 %) | 0 | 0 | 99 % | 315 |
| Release B | 200 | 173 | 501 | 743 | 30015 | 88 (1.7 %) | 0 | 0 | 100 % | 320 |

**Mixed (85 % page views, 15 % full matches as fast as possible), 1 000 players:**

| Run | Users at once | req/s | p50 ms | p95 ms | p99 ms | No answer in 30 s | Busy 503 | Other 4xx/429 | CPU | RSS MB |
|---|---|---|---|---|---|---|---|---|---|---|
| Main | 10 | 15 | 527 | 1223 | 1943 | 2 (0.4 %) | 0 | 0 | 92 % | 316 |
| Main | 50 | 18 | 1225 | 8178 | 30005 | 15 (2.0 %) | 0 | 0 | 88 % | 320 |
| Main | 200 | 17 | 2024 | 30027 | 30033 | 176 (22.7 %) | 0 | 5 | 88 % | 322 |
| Release B | 10 | 24 | 181 | 1108 | 1238 | 0 (0.0 %) | 0 | 0 | 91 % | 238 |
| Release B | 50 | 26 | 98 | 6718 | 7337 | 1 (0.1 %) | 0 | 14 | 91 % | 320 |
| Release B | 200 | 33 | 107 | 21000 | 23030 | 2 (0.1 %) | 192 | 67 | 90 % | 328 |

**Mixed, 10 000 players:**

| Run | Users at once | req/s | p50 ms | p95 ms | p99 ms | No answer in 30 s | Busy 503 | Other 4xx/429 | CPU | RSS MB |
|---|---|---|---|---|---|---|---|---|---|---|
| Main | 10 | 1 | 3072 | 21816 | 30005 | 2 (2.8 %) | 0 | 0 | 98 % | 545 |
| Main | 50 | 2 | 5581 | 30007 | 30007 | 49 (34.8 %) | 0 | 0 | 99 % | 762 |
| Main | 200 | 4 | 30025 | 30029 | 30029 | 199 (67.7 %) | 0 | 0 | 95 % | 739 |
| Release B | 10 | 3 | 5496 | 9162 | 9644 | 0 (0.0 %) | 0 | 0 | 99 % | 718 |
| Release B | 50 | 12 | 532 | 20862 | 27864 | 3 (0.3 %) | 260 | 43 | 94 % | 780 |
| Release B | 200 | 142 | 415 | 1056 | 30018 | 108 (2.3 %) | 585 | 1 | 101 % | 721 |

**Realistic players, 10 000 registered** (each simulated player reads a page for 8–20 s, and 3 in
10 times plays a match with another player instead: create, join, both Ready, chat, both match
rooms polling every 2.5 s for 30 s, both report; "users at once" counts the simulated players, a
match brings in a second one):

| Run | Users at once | req/s | p50 ms | p95 ms | p99 ms | No answer in 30 s | Busy 503 | Other 4xx/429 | CPU | RSS MB |
|---|---|---|---|---|---|---|---|---|---|---|
| Main | 100 | 3 | 30001 | 30024 | 30027 | 353 (65.5 %) | 0 | 6 | 97 % | 710 |
| Main | 300 | 5 | 30059 | 41283 | 49425 | 813 (100.0 %) | 0 | 0 | 94 % | 779 |
| Main | 600 | 11 | 30002 | 37140 | 49523 | 1650 (100.0 %) | 0 | 0 | 93 % | 741 |
| Release B | 100 | 18 | 367 | 18802 | 26235 | 3 (0.1 %) | 305 | 414 | 80 % | 778 |
| Release B | 300 | 37 | 265 | 5576 | 22700 | 7 (0.1 %) | 996 | 1486 | 73 % | 816 |
| Release B | 600 | 46 | 381 | 8247 | 28251 | 60 (0.8 %) | 1770 | 1125 | 76 % | 810 |
| Release B | 1000 | 57 | 417 | 11742 | 28765 | 104 (1.1 %) | 2602 | 426 | 74 % | 821 |
| Release B | 1500 | 69 | 280 | 33140 | 41279 | 915 (8.7 %) | 2768 | 119 | 62 % | 817 |

**Realistic players, 2 000 registered** (same mix):

| Run | Users at once | req/s | p50 ms | p95 ms | p99 ms | No answer in 30 s | Busy 503 | Other 4xx/429 | CPU | RSS MB |
|---|---|---|---|---|---|---|---|---|---|---|
| Main | 50 | 13 | 746 | 3821 | 24310 | 17 (1.0 %) | 0 | 12 | 50 % | 379 |
| Main | 100 | 10 | 1406 | 30002 | 30008 | 210 (12.7 %) | 0 | 2 | 51 % | 374 |
| Main | 200 | 7 | 3574 | 30032 | 30035 | 563 (37.4 %) | 0 | 0 | 91 % | 392 |
| Main | 400 | 9 | 30000 | 30059 | 49422 | 1090 (51.9 %) | 0 | 33 | 91 % | 399 |
| Release B | 50 | 23 | 48 | 909 | 2736 | 0 (0.0 %) | 0 | 0 | 61 % | 442 |
| Release B | 100 | 30 | 83 | 7434 | 8570 | 1 (0.0 %) | 0 | 66 | 79 % | 466 |
| Release B | 200 | 33 | 101 | 20588 | 25297 | 4 (0.1 %) | 133 | 208 | 82 % | 492 |
| Release B | 400 | 65 | 84 | 17171 | 21465 | 0 (0.0 %) | 1002 | 2083 | 80 % | 525 |

Player actions actually completed per second in the realistic runs at 2 000 registered (measured
from the answers): **main 3.1 → 1.2–1.4 as load rises** (it slows down under its own backlog);
**Release B 4.8 → 6.2 → 6.0 → 7.8**. With 50 players at once on Release B every match action was
answered in about half a second (p95 2–3 s); at 100, actions waited 4–5 s; at 200 and more,
actions queue for up to ~20 s or are refused with "busy", while pages and the match-room poll
stay fast (p50 under 0.1 s). The 403 answers in these runs are match-room polls from players
whose join had been refused (they are not in that match), not errors.

**Spike: 1 000 page views at the same instant** (2 000 players, Release B): all answered within
2.1 s (998 OK, 2 connection errors), p50 1.1 s, p95 1.9 s; the next page 3 ms later.

**Endurance: 10 minutes, 300 players at once with 1.5–4.5 s pauses, mixed** (2 000 players,
Release B): 38 397 requests, p50 96 ms; memory flat at 430–480 MB for the whole run (no leak;
it ends at ~500 MB because the data grew by ~3 000 matches), event-loop lag average 59 ms; the
action queue stayed at 150–210 (more actions than the save rate allows), so 4 858 requests
(12.7 % of all requests, all of them actions) were refused at once with "busy", and 8 of 38 397
went unanswered.

## 8. How many players can TokenBlox handle?

### 8.1 What was measured on one process (this machine)

| Registered players | One save | Player actions per second (max) | Page views per second | Measured comfortable load* |
|---|---|---|---|---|
| 1 000 | ~70 ms | ~13 (estimated from save time; mixed test: 24–33 req/s incl. actions) | ~600 | — |
| 2 000 | ~130 ms | **6–8 measured** | — | **~50 heavy players at once** (match every minute) |
| 10 000 | 0.55–0.9 s | **~1–1.5** | ~170 | fewer than 100 heavy players; pages stay fast up to 1 500 at once, actions do not |
| 100 000 | ~12 s | < 0.1 | — | not usable |
| ~150 000–200 000 | save impossible (string too long for V8) | — | — | **hard limit of the single-file design** |

\* "Comfortable": no timeouts, match actions answered within ~2–3 s at p95.

### 8.2 From measured to real players (estimates)

The tests above make every simulated player play a match about once a minute, far more than real
players. An **estimate** with a more typical pattern — a player online plays one match every
~10 minutes (7 actions: create, join, 2 Ready, chat, 2 reports) and opens a page every ~10 s, plus
the match-room poll while playing (≈ 0.012 actions/s and ≈ 0.15 requests/s per online player):

| Registered players | Online players the single process can carry (estimate, Release B) | Limited by |
|---|---|---|
| 1 000 | ~1 000 | actions (≈ 13/s) and page views (≈ 600/s) |
| 2 000 | ~500 | actions (≈ 6–8/s) |
| 10 000 | ~100 | actions (≈ 1.2/s) |
| 50 000+ | a few dozen | saves of several seconds |

The registered count matters more than the online count, because every action rewrites every
player's data. Main reached the same limits sooner and, past them, stopped answering instead of
saying "busy" (sections 7.2, 7.5).

### 8.3 What each scale needs (estimates — architecture from section 6, nothing implemented)

Assumptions: with data in PostgreSQL (stages B–C) a page costs ~2–5 ms of CPU and an action
~2–10 ms of database time instead of a whole-file save; ≈ 0.15 requests/s and ≈ 0.012 actions/s
per online player; one Node process per vCPU; ~50 % headroom. Costs and exact sizes must be
checked against real traffic and Railway's current plans before buying anything.

| Online at once | Registered (typical) | Needed | Rough infrastructure |
|---|---|---|---|
| **1 000** | ≤ 2 000 | Release B as is, plus Railway/Cloudflare settings (section 9) and retention (stage A). Beyond ~2 000 registered: stage 0 or B. | 1 Railway instance, 2 vCPU / 4 GB, volume; Cloudflare caching static files |
| **10 000** | 50 000–200 000 | Stages A, B, C (single file cannot hold the data) | 2–4 app instances (2–4 vCPU each), managed PostgreSQL 4–8 vCPU / 16–32 GB with connection pooling, one job runner by advisory lock |
| **50 000** | ~0.5 M | + stage D: shared rate limits/sessions cache (Redis), server-sent events instead of 2.5 s polling, read replicas for leaderboards/profiles | 8–15 app instances, PostgreSQL primary 16 vCPU + 1–2 read replicas, Redis, CDN for all static files |
| **100 000** | ~1 M | + partitioned tables (notifications, chat, audit, ledger by month), background work moved to a job queue | 15–30 app instances, larger primary (32 vCPU) + replicas, Redis cluster |
| **500 000** | several M | + a dedicated realtime service (WebSocket/SSE gateway), sharding or a distributed PostgreSQL (e.g. Citus), multi-region read paths | 60–150 app instances across regions; this is beyond a single Railway project and needs a platform/infra team |
| **1 000 000** | 10 M+ | everything above, plus a separate finance service and per-region capacity planning | 120–300 app instances (≈ 150 000 requests/s at 0.15 per player), sharded database tier, realtime tier sized for ~1 M open connections |

**Can 1 million registered accounts run today? No.** The single file would be ~3.7 GB of JSON
(measured 370 MB per 100 000 players of this shape), well past both V8's string limit and the
memory of any one process; even 100 000 already takes ~12 s per save. 1 M registered accounts
need stage B at least; 1 M players *online at once* need every stage above and a different
hosting setup than one Railway service.

## 9. Railway and Cloudflare: recommended settings (not changed — your decision)

Nothing on Railway or Cloudflare was changed. Recommended, in order of value:

1. **Railway draining time.** Graceful shutdown (finding 11, 25) only helps if Railway waits
   between SIGTERM and SIGKILL. Railway's setting is `RAILWAY_DEPLOYMENT_DRAINING_SECONDS`
   (service variable, or Deploy settings, or `railway.json`); recent Railway forum answers say it
   defaults to 0. Set it to **30** (TokenBlox exits by itself within `SHUTDOWN_GRACE_MS`, 20 s).
2. **Start command `node server.js`** (not `npm start`), so SIGTERM reaches Node directly. The
   repo has no Railway config, so Railway currently runs `npm start`, which runs `node server.js`
   under npm.
3. **One instance with a volume** — keep it that way until the storage change (section 5).
   Do not add replicas. Size it for memory: about 4× db.json at peak (measured 3.3 GB RSS for a
   370 MB file), plus headroom. CPU above 2 vCPU does not help one Node process.
4. **Cloudflare cache rules** for `/styles.css?v=*`, `/app.js?v=*`, `/fonts/*`, `/brand/*`:
   "Cache everything", respect origin headers (the server now sends a one-year `immutable`
   cache for versioned files and `ETag`s). Never cache HTML pages or `/api/*` (they are
   per-player). This moves static traffic off the single process entirely.
5. **Cloudflare in front of every request** (proxied DNS) with `TRUST_PROXY=cloudflare` and the
   `X-TokenBlox-Edge` secret (already supported), so rate limits and country rules see real
   addresses. Cloudflare's 100-second origin timeout is longer than the server's own 25-second
   queue limit, so players get "busy, try again" from TokenBlox, not a Cloudflare 524 page.
6. **Health check** `GET /login` (renders a page) rather than only an open port; internal
   `/healthz` now also shows the queue, save times, slow pages and memory.
7. Watch the new alerts in Admin → Security: `slow_saves` (average save > 750 ms: the data has
   outgrown the single file), `action_backlog` (100+ actions waiting), `slow_pages`.

## 10. Remaining limits and next steps

What Release B does **not** solve (measured or by design):

- **Every action writes the whole database.** At 10 000 registered players with this data
  shape an action costs ~0.6–0.9 s and actions are one at a time, so the site handles roughly
  **1–1.5 actions per second** at that size (section 8). That is the hard ceiling and only the
  storage change (section 6, stages 0/B) lifts it.
- **Registered accounts are limited by memory and V8's string size**: roughly 200 000 players
  of this shape before one save cannot be written at all; long before that, saves take many
  seconds.
- **One process, one instance**: no horizontal scaling (section 5), so a deploy is a short
  outage (now a clean one).
- **Match-room polling** (every 2.5 s per open room) is cheap per request but grows with the
  number of open rooms; server-sent events or "changed since" checks are part of stage D.
- **Notifications, audit log, chat and security events are never pruned** (stage A, your
  decision).
- **New connections under heavy page-view load.** Node (22, libuv 1.51 here) takes in about one
  new connection per turn of its event loop; between queued actions the server now gives it extra
  turns (finding 24), but a long burst of page views on *new* connections can still wait (1.65 %
  of requests timed out at 200 browsing users on 10 000-player data, against 7.4 % on main).
  Behind Railway's and Cloudflare's proxies, which keep connections to the server open and reuse
  them, far fewer new connections reach the process than in this test; several instances
  (stage D) remove the limit.
- **Safari/Firefox** were not tested here (no WebKit/Firefox in this environment); only
  Chromium device emulation.

Next steps, smallest first (each needs your approval):

1. Apply the Railway/Cloudflare settings in section 9 (no code).
2. Decide data retention (stage A) — biggest effect for the least work on how fast saves grow.
3. Stage 0 group commit (days) if you need more actions per second before the database work.
4. Stage B: players, sessions, matches, tournaments, tickets and notifications to PostgreSQL
   (weeks), then stage C (money on the same database) with a finance review, then stage D
   (several instances).
