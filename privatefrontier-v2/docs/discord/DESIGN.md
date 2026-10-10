# Discord, tournament and owner-finance project: audit and design (Phase 1)

Status: **design approved with changes.** The owner's decisions are in `PROGRESS.md` and override this file where they differ (notably: host failure alerts staff only; alert threads live in the tournament channel and each alert deletes itself after 15 minutes; Bonus Tokens cannot buy VIP; website tournament sign-up needs Roblox).
Progress log: `docs/discord/PROGRESS.md`.

The owner's rules for this project apply throughout:
- Nothing is merged, deployed, posted to the live Discord server, or done to a live balance without the owner's explicit approval.
- No DMs for tournament matches.
- No unbacked cash obligations.
- No second giveaway or tournament engine.
- Discord IDs (never usernames) are the identity.
- The bot server's IP is never used for country checks.

---

## 1. What exists today (audit summary)

### 1.1 Discord bot (`privatefrontier-bot/src/index.js`, 3 200 lines, discord.js 14)

**Gateway and commands**
- Gateway intents are `Guilds` and `GuildMessages`; `MessageContent` is optional.
- Slash commands are registered on every start.

**Interactions**
- One `interactionCreate` chain routes `prefix:action:id` custom IDs. Support tickets use `ticketq:*`, `syncticket:*`, `reopenreview:*` and `case:*`.
- These buttons are **stateless and survive restarts**, because the ID carries the ticket ID and state is re-read from the website.
- Only `ticketopen:*` stops working after a restart; it uses an in-memory map.

**Talking to the website**
- The website API is `/api/bot/*` with `Authorization: Bearer BOT_API_KEY`, checked with a timing-safe compare.
- Failures log a security event, add an IP strike and are rate limited.
- Users are identified by `discordId` (`/^\d{10,30}$/`).

**Outbox**
- The bot **polls**:
  - the support outbox every 3 s (`queue`, `queueUpdates`, `tickets`, `messages`, `updates`, `reopenRequests`);
  - the notification DM outbox every 5 s;
  - name sync every 10 min.
- Delivery is idempotent through version counters (`discordStateVersion` / `…DeliveredVersion`, acked with `max()`).

**DMs**
- The website notification outbox DMs `match_found`, `match_joined`, `match_dispute`, `team_invite`, `tip_received` (also used for giveaway winners), `security_alert`…
- It also DMs **tournament notifications whose titles match "starting soon / check-in open / Tournament started / did not start / delayed"** (`server.js` `dmWorthy`).
- Any DM failure, even a temporary one, is marked permanent (`dmFailedAt`).

**Not present**
- No giveaway or tournament integration in the bot.
- No private threads.
- No role sync.
- No bot tests and no Discord mock.
- Manual `/tournamentpost` and `/matchpost` commands post hand-written embeds.

**Bot state:** `privatefrontier-bot/data/state.json` holds guild setup, warnings and cases. Ticket state lives on the website.

### 1.2 Giveaways (`lib/giveaways.js`)

**Fields**
- `title`, `prizeCents` per winner, `winnerCount` 1–10, `vipOnly` (default true), `status` open/ended/cancelled, `entrantIds`, `winnerIds`, `endsAt`, `fundedFrom`, `fundedCents`.
- No description, no start time, no prize type.

**Creation**
- Permission: `giveaways` (Mod has it by default).
- `economy.reserve('giveaway:<id>')` takes the full prize from business funds (owner) or the staff budget (staff), **before** the giveaway exists.

**Entry rules (website)**
- Open and before `endsAt`.
- Not banned, restricted or suspended.
- Not staff.
- VIP when `vipOnly`.
- Not already entered.
- **No Roblox or country check.**

**Draw**
- Fisher-Yates with `crypto.randomInt`, from the 5 s tick or by staff.
- Payment: `economy.payFromReserve` → **backed Tokens only**, idempotency key `giveaway:<id>:<uid>`; the remainder is released.
- Cancelling releases the reservation.
- An integrity check flags any prize paid twice and any prize paid to someone who was not drawn.

**Discord:** none. Winners get a `tip_received` notification, which becomes a **DM**.

### 1.3 Gift card store (`lib/giftshop.js`)

**Data model**
- A card is one product at one fixed price; there are no variants.
- Codes are AES-GCM encrypted, with an HMAC fingerprint and `last4`.
- A code is "in stock" when `!soldAt`. **There is no reserved/delivered status and no way to hold a code for anything but a sale.**

**Selling and revealing**
- `buy()` → `economy.sell` with `funded` Tokens only.
- Delivery `gcp_…` records which code the buyer received.
- Reveal: owner-only, refused after a refund, re-checks the card's regions against the buyer's verified country, and is audited.

### 1.4 Tournaments (`lib/tournaments.js`)

**Formats:** single elimination (fixed tree), double elimination (stages paired by loss count), round robin (circle method, up to 32), Swiss (2–10 rounds), groups → bracket, and the ladders "Most wins" / "Points race".

**Registration**
- Open and full states only.
- 2v2: the team owner registers a 2-person team; both players must be eligible.
- Country rule: feature `tournaments` (non-money). It uses the network country, **otherwise the player's residence**.
- **No Roblox check.**
- Late join (single elimination): bye slots during `lateJoinMinutes`.

**Check-in**
- Staff open it, or it opens automatically `checkInLeadMinutes` before the start.
- 2v2 needs both players.
- Players who have not checked in become `no_show` at the start.

**Matches**
- `createTournamentMatch` makes a normal `db.matches` row (`source:'tournament'`, `entryCents:0`).
- `creatorId` = captain of entrant A, which is the **higher seed** / the player already in the queue.
- Status is `ready` with `readyExpiresAt = readyMinutes` (default 10), or `active` + `autoStarted` when auto-start or late join is used.

**No-shows and results**
- When a ready check expires with one side fully ready, that side wins by forfeit (`noShowWinner`, if `noShowForfeit`).
- Ladder matches are voided.
- A recorded result can never be overwritten.

**Host link**
- `POST /matches/:id/host-server`: only `creatorId` may post it, and the link must be `https://` on `roblox.com`, `www.roblox.com` or `ro.blox.com` (host check only).
- **The match room hides the host box and the join button for tournament matches**, so tournament players today have no way to share a server link.

**Deadlines** are stored timestamps checked by the 5 s server tick. The only warnings are the 15-minute "starting soon" reminder and "check-in open". **There are no warnings before the ready deadline.**

**Prizes**
- Backed Tokens only, reserved up front (`fundPrize` → `reserved:tournament:<id>`).
- Paid with `payFromReserve`, idempotency key `tournament:<id>:<uid>:<label>`.
- There are no entry fees.

### 1.5 Finance (`lib/finance.js`, `lib/economy.js`, `lib/cash.js`)

**Ledger pools**
- `promo` = **legacy, unbacked, frozen** (`legacyTokensUsable` off).
- `funded_pending` and `funded` = backed.
- Real Money is USD in the journal (`player:<id>:cash:available|hold|withdrawal`).
- `appendLedger` refuses new positive `promo` entries (only legacy returns are allowed), and refuses backed credits without a `fundingRef`/`returnOf`.
- PostgreSQL has `CHECK (pool IN ('promo','funded_pending','funded'))`.

**Spending**
- Shop, VIP, tools and stickers: legacy-if-unfrozen, then funded.
- Gift cards: funded only.
- Tips: transfer, VIP only.
- Token matches: legacy only.
- Cash matches: Real Money, then funded.
- Withdrawals: Real Money only.

**Admin tools**
- Owner grants (`/admin/finance/grants`, two-step code, delay and second approver for large amounts).
- Staff grants from an owner-funded budget.
- Owner removal of legacy Tokens.
- `reverseGroup`.

**Dashboards:** Admin → Finance (position, reserves…), Admin → Analytics → Players (LEGACY / BACKED (CLEARING) / BACKED tiles).

**Gaps:**
- There is **no per-player Token freeze**.
- The **header balance is the total of all pools**, which includes frozen legacy Tokens.
- Three Token-moving routes have no two-step code: staff grant, legacy removal and owner decision reversal.

---

## 2. Architecture for Discord (Phase 2)

### 2.1 Principles
1. **The website is the only engine.** The bot renders state and forwards button presses. It never decides eligibility, never stores giveaway or tournament data, and never moves money.
2. **Desired state, not fire-and-forget events.** Each giveaway and tournament carries a `discord` block (`channelId`, `messageId`, `version`, `deliveredVersion`, `missingAt`, `lastError`). Every relevant website change bumps `version`. The bot asks for "what is out of date" and renders the **latest** state. This works the same way as the support outbox, which already survives restarts and duplicates. It also means many quick changes (for example 50 entries in 10 s) collapse into **one** Discord edit.
3. **Website flows never wait for Discord.** No network calls inside POST handlers (house rule). A Discord outage only delays announcements; it never blocks entering, registering or playing.
4. **Off by default.** A new owner switch, *Admin → Platform → Discord: Off / Live*, defaults to **Off**. Merging the code posts nothing until the owner turns it on.

### 2.2 Website ↔ bot API (new, under `/api/bot/discord/*`, same Bearer key)

| Route | Purpose |
|---|---|
| `GET /discord/outbox` | One combined reply: announcements to post or edit, private alerts to deliver, threads to create or archive. Added to the existing 3 s support poll, so there is **no new polling loop**. |
| `POST /discord/announce/:kind/:id/claim` | The bot is about to post: the website records `postingSince` and a token, so two bot processes cannot post twice. |
| `POST /discord/announce/:kind/:id/link` | `{messageId, version}` after posting or editing. |
| `POST /discord/announce/:kind/:id/missing` | Discord says the message was deleted (10008). The website clears the link; the next poll re-posts if the item is still active. |
| `POST /discord/interact` | `{discordId, guildId, channelId, action, targetId, values, interactionId}`. The website runs every check and returns a **view model** (title, lines, buttons, ephemeral). The bot only draws it. |
| `POST /discord/alerts/:id/sent` / `failed` | Acknowledges a private alert. A temporary failure is retried with backoff; only a permanent failure stops retries. |
| `POST /discord/alert-room` | Records or forgets a player's private alert thread (§5). |

**Duplicate-post protection**
- If the bot crashes between "post" and "link", the next poll finds the message by scanning the channel's recent bot messages for the button custom ID that contains the giveaway or tournament ID, and links it instead of posting again.
- This gives exactly one announcement per item even across crashes.

### 2.3 Buttons (persistent, stateless custom IDs)
`tbx:gw:enter:<gvw_id>`, `tbx:tr:join:<trn_id>`, `tbx:tr:team:<trn_id>` (team select menu), `tbx:tr:checkin:<trn_id>`, `tbx:tr:match:<trn_id>`, `tbx:tr:refresh:<trn_id>`, `tbx:alerts:setup`.

"View on TokenBlox", "Open Match Room" and "Join Roblox Server" are link buttons.

**Handling a press**
- The bot `deferReply({ephemeral:true})`s within Discord's 3-second limit, then calls `/discord/interact`.
- Every reply is ephemeral.
- The bot ignores interactions from other guilds, or from channels other than the configured giveaway and tournament channels.

### 2.4 Identity and security
- **Who pressed:** the user ID comes from `interaction.user.id`, delivered by Discord over the bot's authenticated gateway connection. Players cannot forge it. Usernames are never used.
- **Bot to website:** authenticated with the existing Bearer key (timing-safe compare, strikes and rate limit on failure).
- **Repeat clicks:** handled by state (already entered or registered → "You're already in"). Nothing is keyed on a click count, and every action is serialized like every other POST.
- **Private match info:** only returned to the Discord ID that belongs to one of that match's players. Everyone else gets "Waiting for your next match" or "not registered".
- **Country:** the bot's IP is never used. Tournaments already fall back to the player's **residence** (now set automatically from their verified website visits), so Discord registration uses the same rule. Real-Money giveaways and gift-card giveaways need the verified location at entry time, so they answer "Open TokenBlox to enter this one" (the spec allows sending players to the website for checks that need a session).

### 2.5 Performance
- One extra JSON block on an existing 3 s poll.
- The outbox only scans open giveaways, active tournaments and live tournament matches, through small indexes rather than the whole db.
- Edits are debounced to at most one per announcement every 10 s, well under Discord's limit of 5 edits per 5 s per channel.
- Interaction handlers are synchronous db work (about 1 ms).
- This will be measured with the existing perf harness (`scripts/perf/`) before and after.

---

## 3. Giveaways (Phase 3)

### 3.1 Announcement and participation
- **Embed:** title, description (new optional field), prize and prize type, winners, live participant count, start (`createdAt`), end `<t:…:R>`, VIP-only, status.
- **Buttons:** 🎉 Participate and View on TokenBlox.
- **Participate** runs the existing `canEnter` plus a **Discord-only** Roblox-linked check (website rules unchanged, as the spec says). The ephemeral answers are exactly the owner's texts:
  - entered
  - Roblox required, with a Link Roblox Account button
  - no account, with a Go to TokenBlox button
  - already entered
  - ended or expired
  - cancelled
  - VIP only
  - restricted
  - temporary error
- **When it ends:** the message is edited to show disabled buttons, the winners (TokenBlox names) and the prize status.

### 3.2 Four prize types, each with an owner ON/OFF switch

Settings: `settings.giveaways.prizeTypes`. Defaults: **Real Tokens ON (today's behaviour), the other three OFF.**

| Type | Funding at creation | On draw | Notes |
|---|---|---|---|
| Real Tokens | Unchanged: `reserve('giveaway:<id>')` from business funds or staff budget | Unchanged: `payFromReserve` (backed) | |
| Bonus (promotional) Tokens | No cash reservation; recorded as a promotional commitment | Credit to the separate Bonus ledger (§7), idempotency key `giveaway:<id>:<uid>` | Needs Phase 7. Owner only (question 11). |
| Real Money (USD) | `reserve` business funds in USD before opening, using the same path as the owner's cash grant | Journal `reserved:giveaway:<id>` → winner's cash **hold** for `winnerHoldDays`, like other winnings | **Switch cannot be turned on while real money is off.** Entry is website-only (verified country) with a new country feature `giveaway_cash`, blocked everywhere by default. |
| Gift Card | Reserve N real codes from the store (below) | Assign one reserved code per winner through a gift-store delivery | Only cards and prices that exist in the store, with enough unreserved stock. |

### 3.3 Gift-card reservations (store change, sales logic untouched)

**New code fields**
- Codes get `reservedFor: 'giveaway:<id>'`, `reservedAt` and `reservedBy`.
- `stockOf` and the sale picker skip reserved codes, so a reserved code can never be sold and a sold code can never be reserved.
- Every step runs in one synchronous handler, so two giveaways cannot take the same code.

**Delivery**
- The winner gets a normal `gcp_` delivery with `source:'giveaway'`, `giveawayId` and no order.
- The **existing reveal flow** is reused: owner-only, region check and audit.
- Codes never appear in Discord.

**Release:** cancelling, or having fewer entrants than winners, unreserves the codes that were not used.

**Failure handling**
- If the winner's country cannot use the card at reveal, the delivery stays **unrevealed** and goes to the owner's queue: *re-assign / substitute / manual fulfilment*.
- These steps are audited and only the last 4 characters of a code are shown.
- Nothing is marked delivered until the winner can actually reveal it.

**Accounting:** a giveaway code is inventory the business already owns, so no Tokens are reserved. Analytics records "gift cards given away" at face value (question 14).

### 3.4 Gaps found (fixed in this phase, with tests)
- Giveaway creation does not check the daily staff mint limit (`staffMintCheck`).
- Winner notices are DMs (`tip_received` type). Giveaway wins will use their own `giveaway_won` type, shown on the website and in the announcement.

---

## 4. Tournaments in Discord (Phase 4)

### 4.1 Announcement
**Embed:** name, description, game, 1v1/2v2, format, region, rules (shortened, with a link to the full rules), prize pool and type, split, entrants out of capacity, start `<t:…:F>` / `<t:…:R>`, registration status, check-in requirement, status.

**Buttons:** 🏆 Join (only while registration is open, or during late join), ✅ Check In (only during check-in), ⚔️ My Tournament Match (once the tournament is running), View Tournament.

**The message is edited when:**
- the entrant count changes, or the tournament fills;
- registration closes, or check-in opens;
- the start time changes;
- the tournament starts, pauses or resumes, is cancelled or completes;
- the winners are confirmed.

### 4.2 Registration
- **1v1:** the existing `registerEntrant` plus the Discord-only Roblox check, with the owner's exact texts.
- **Every other answer** (already registered, full, closed, banned, country, cancelled, late join open/closed, error) comes from the engine's own messages, mapped to the owner's wording.
- **2v2:** the captain presses Join.
  - One eligible team: it is registered directly.
  - Several eligible teams: a private select menu (`tbx:tr:team`) lists them.
  - None: a Manage Teams link.
  - Validation reuses `eligibleTeamForRegistration` (ownership, 2 eligible members, duplicate team or player, capacity, mode, country). No Discord team system.
- After a successful registration, the IMPORTANT notice is shown with a **Set up private alerts** button. It never claims notifications are on, because the bot cannot check that.

### 4.3 Check-in
The button calls the existing `checkInEntrant`. In 2v2, each teammate checks in for themselves, as the website rules already require. Periods and consequences are unchanged.

---

## 5. Private match info and alerts (Phase 5)

### 5.1 My Tournament Match (ephemeral)
**Fields:** tournament, round, mode, opponent (respecting hidden opponents: "Hidden until both sides are ready"), selected host, status, ready deadline `<t:…:R>`, your ready status.

**Buttons**
- 🎮 Open Match Room (`https://tokenblox.site/matches/<id>`)
- 🟢 Join Roblox Server, only when the host has posted a valid link and the presser is a player in that match
- 🔄 Refresh

**Other states**
- With no match yet: "⏳ Waiting for Your Next Match".
- Auto-started matches show **no ready deadline**. They show the start time and the existing join (7 min) and no-show claim rules instead.

### 5.2 Private alerts: recommended method is one private thread per player
Discord has no way to start an ephemeral message, and DMs are not allowed here.

**Why threads**
- Private channels don't scale: there is a hard limit of 500 channels per server, categories included.
- **Private threads** don't count toward that limit. Only *active* threads count toward 1 000, and archived threads don't count.
- A private thread is visible only to the people added to it, plus staff who have Manage Threads.

**Setup**
- **Opt-in:** a "🔔 Set up private alerts" button (on the registration notice, the tournament announcement and in Settings).
- The bot creates **one** private thread for that player (`alerts-<name>`, non-invitable) in a parent channel the owner picks (question 6; an Announcement-type channel cannot hold private threads), adds only that player, and records the thread ID on the account.
- The thread is **reused for every future tournament**.

**Alerts**
- Each alert @mentions the player, so Discord notifies them on their own settings. The bot never claims it can see those settings.
- Alerts: match ready, Roblox link posted, the 5/2/1-minute warnings, next round, opponent replaced, match cancelled.

**Cleanup**
- Threads auto-archive after 7 days of quiet, and a new alert unarchives them.
- If the player leaves the server, or opts out, the thread is deleted.
- If a thread was deleted by hand, the next alert finds it missing (10003), the website forgets it, and the player sees "Set up alerts again" under My Tournament Match.

**If alerts fail:** website notifications and My Tournament Match always keep working. Discord failures never touch the match.

### 5.3 Random host (required)
- In `createTournamentMatch`: `match.hostSide = crypto.randomInt(2) ? 'B' : 'A'`, `match.hostUserId` = that side's captain, plus `hostSelectedAt`.
- The host is stored once, with the match, so it is **never rerolled**.
- **Unchanged:** `creatorId` and the bracket order, so result reporting and seeding behave as before.
- `POST /matches/:id/host-server` accepts `m.hostUserId || m.creatorId`. Normal matches have no `hostUserId`, so **nothing changes for them**.
- The match room will **show** the host box and Join button for tournament matches. Today they are hidden, so this is a visible change.
- The host is shown on the website and in Discord.
- **Link validation becomes stricter:**
  - `https://www.roblox.com/games/<placeId>/…?privateServerLinkCode=<code>`
  - `https://www.roblox.com/share?code=<code>&type=Server`
  - and, if the game has a Roblox place ID set, it must match (question 5).
- **If the host posts no link,** see question 4.

---

## 6. Progression (Phase 6)

### 6.1 Deadline warnings (5 / 2 / 1 minutes)
**No per-player timers.** The existing 5 s tick looks only at live tournament matches in `ready`.

For each player who is **not ready**, it computes which warning is due from the **real** `readyExpiresAt`, and creates an alert keyed `warn:<matchId>:<userId>:<minutes>`. The key makes a duplicate impossible.

**When an alert is skipped**
- At delivery time the website re-checks the alert. It is dropped if the match is no longer `ready`, the player is now ready, the deadline has passed, the match was replaced or cancelled, or a later warning already exists.
- After a bot outage, only the newest still-valid warning is sent.

**Deadlines** are never changed by Discord edits, restarts, refreshes or late delivery.

### 6.2 Next-round notification
When the engine creates a player's next match, an alert `match:<matchId>:<userId>` carries:
- the new opponent (or "hidden");
- the random host;
- the round;
- the official countdown;
- both links.

Older alerts for that player in the same tournament are dropped.

### 6.3 Opponent replacement: format review

Replacement is only fair when a substitute is **idle in the same round, has the same record, is still in the event, and taking them doesn't break anyone else's pairing**. Replacing is never allowed with eliminated or disqualified players, players who already played this round, or players in another active match.

| Format | Is replacement valid? | Why / who could replace |
|---|---|---|
| **Single elimination** | **Round 1 only**, and only from a **reserve list** (new: checked-in players who registered after the event was full). | In a fixed tree everyone in round r already has an opponent. A round-r winner waiting for r+1 would play twice in one round and fill two slots at once, which breaks the bracket. From round 2 on there is no legitimate substitute. |
| **Double elimination** | **Only with this stage's bye holder** (the odd player out with the same number of losses). | The bye holder is idle and on the same record, so the pairing stays fair; their bye is then cancelled. Anyone else is already paired. |
| **Round robin** | **No.** | The schedule is fixed and everyone plays everyone once. A substitute would play an extra game, and points would no longer compare. The standard rule is a forfeit for the missing player (today's rule). |
| **Swiss** | **Only with this round's bye holder**, and only if they haven't met A yet. | Same as double elimination; the bye points are then not given. |
| **Groups → bracket** | **No** in groups (round robin). **No** in the playoff bracket. | Non-qualifiers are eliminated, so there is nobody to bring in. |
| **Most wins / Points race (ladder)** | **Yes, always.** | It is an open queue: A is put back at the **front** of the queue with no penalty, and paired with the next waiting player. Today the match is just voided. |

The same rules apply to 2v2. A substitute team must be fully available (both players), and a side counts as missing unless **both** of its players are ready (today's rule).

**When a replacement happens**
- The old match becomes `cancelled` with reason "Opponent replaced". It stays in history, and its alerts are cancelled.
- The node records `replacedMatchIds`.
- A new match gets a new deadline, a new random host and new links, and all affected players are told.
- The missing entrant is marked `no_show` (out of the event, no prize).
- Completed results are never rewritten.

**When nobody valid exists**
- The spec asks to pause for staff instead of advancing someone under an undefined rule.
- But today's engine **already has a defined rule** (`noShowForfeit`: the ready side wins). See question 1.

---

## 7. Bonus Tokens: separate promotional ledger (Phase 7)

### 7.1 Why a separate ledger and not a fourth pool
The existing word "promo" already means the **frozen legacy** Tokens. A fourth pool in `db.ledger` would touch:
- `userBalance` and the header total;
- `poolOf`, which silently maps unknown pools to legacy;
- analytics' hard-coded three-pool sums;
- `poolIssues`;
- the PostgreSQL `CHECK` constraints;
- every spend order.

A **separate ledger** (`db.promoLedger`) changes none of the existing rules or totals:

**Entries**
- Fields: `{id, userId, amountCents, type, source:{kind:'giveaway'|'tournament'|'adjustment', id}, idemKey (unique), actorUserId, balanceBefore/After, createdAt, sealV, seal}`, using the same HMAC seal as the main ledger.
- No negative balances are allowed.

**Balances and storage**
- `promo.balance(db, uid)` is its own number. It is **never** added to Tokens, cash or the header total.
- PostgreSQL gets an **additive** migration v4: a new `fin_promo_ledger` table with its own checks. No existing table or migration changes.

**Name:** players see **"Bonus Tokens — promotional, can't be withdrawn or cashed out"**. Internally the type is `promotional`, to avoid confusion with the existing *backed* "purchase bonus". The frozen legacy Tokens stay exactly as they are.

### 7.2 Spending switches
**The switches**
- **Global:** `settings.finance.promotional.spendingEnabled`, **default OFF**.
- **Per player:** `user.promoSpending = {mode:'follow'|'enabled'|'disabled', changedAt, changedBy, reason}`, default `follow` (question 11c).
- **Categories:** `cosmetics`, `stickers`, `tools`, `vip` (owner ticks which ones).
- **Never allowed:** gift cards, tips/transfers, Real Money, withdrawals, Token or cash match stakes.
- Effective rule: `globalOn && playerAllowed && categoryAllowed`.

**Paying**
- The player **explicitly** picks "Pay with Bonus Tokens" in the existing *Pay with* menu.
- **No mixing:** a purchase is paid entirely in Bonus Tokens or entirely in the other balances, so nothing is ever consumed silently.
- **Revenue:** a sale paid with Bonus Tokens books no revenue. It is recorded as `promotional_redeemed` in analytics.

**No races:** POSTs already run one at a time and the check plus the debit happen in the same synchronous step, so a switch change can't land mid-purchase. Each sale stores the policy it was made under.

**Messages:** "Insufficient spendable Tokens for this purchase. You have 25 Bonus Tokens, but Bonus Tokens can't be used for this purchase right now." The player is never told they have no balance when they have restricted funds.

**Changing a switch:** owner only, two-step code, mandatory reason, audited with before and after values.

### 7.3 Promotional prize pools
- **Tournaments** get a prize type: *Real Tokens* (unchanged, reserved up front) or *Bonus Tokens*. Bonus has no reservation; each place is paid to the Bonus ledger with the existing idempotency key pattern.
- **Giveaways:** see §3.2.
- **Optional cap:** a monthly issuance cap for Bonus Tokens (question 11g).

---

## 8. Owner finance dashboard (Phase 7)

**Where:** *Admin → Finance → Players*, owner only. That means `isOwner`, not just `finance_view`.

**Search:** by name, Discord ID or Roblox name.

**Per player, every type separate, never one combined total**
- Account: Discord account and Roblox status.
- Real Money: available, pending (withdrawal), held (winnings hold, payment hold, review), each read from the journal accounts.
- Backed Tokens: available, clearing, and locked in matches.
- Legacy Tokens: frozen.
- Bonus Tokens: total, spendable now, and restricted (with the reason: global off, player off, or category).

**History**, filterable: purchases, giveaway winnings, tournament winnings, withdrawals, refunds, adjustments, and Bonus ledger entries.

**Promotional controls on the same page:** global status, the player's mode, permitted categories, last change, by whom and why.

---

## 9. Reason-based adjustments (Phase 7)

**Route:** `/admin/finance/adjustments`, owner only, with a fresh two-step code, a typed confirmation sentence and a `requestKey` idempotency key.

**Each adjustment records**
- player, balance type, credit/debit, amount;
- reason category (the owner's eight examples) plus written reason;
- evidence reference;
- balances before and after, owner, time;
- ledger and journal IDs;
- status, `reversesId` / `reversedById`, and an appeal.

| Balance type | Credit | Debit |
|---|---|---|
| Bonus Tokens | Yes | Yes, up to the current balance |
| Backed Tokens | Yes, via the existing owner grant (business funds, delay and second approver unchanged) | Yes, up to the **unlocked** balance. The backing returns to business funds. Anything already spent is recorded as owed (`receivables`), never as a negative balance (question 13). |
| Real Money | Yes, via the existing cash grant (only while real money is on) | **Built but locked off.** The form explains it isn't enabled. Turning it on needs a later approved rule set and a code change. |

**After each adjustment**
- **Atomicity:** each adjustment is one synchronous change plus `saveDb`. With PostgreSQL, everything commits in one SERIALIZABLE transaction or nothing does.
- **Player:** notified with the category and reason, plus an **Appeal** button. The appeal opens a support ticket linked to the adjustment; the owner can uphold it or reverse it.
- **Reversal:** a linked opposite adjustment. It is refused if it would push any balance below zero.

**Also fixed:** a fresh two-step code is now required on the three existing Token-moving owner/staff routes that lack one (staff grant, legacy removal, decision reversal). Tell me if you'd rather keep them as they are.

---

## 10. Bot changes and tests (Phase 8)

**Code layout**
- New bot code goes in small modules: `src/sync/announcements.js`, `src/sync/alerts.js`, `src/sync/interactions.js`.
- Each takes the Discord client and the website API as parameters, so tests can pass **mocks**.
- The existing 3 200-line `index.js` only wires them in. Ticket code is not touched.

**Tests (all isolated)**
- A fake Discord client records posts, edits, threads, members and failures (429, 10003, 10008, 50013) and drives button presses.
- The real website runs on the preview dummy data (`scripts/perf/harness.js`).
- Every test in the owner's sections 27–30 becomes a named check: `npm run test:discord`, `test:giveaway-prizes`, `test:tournament-discord`, `test:replacement`, `test:promo`, `test:adjustments`.
- **No test talks to the real Discord or changes real data.**

---

## 11. Delivery plan (separate PRs, none merged without approval)

| PR | Content |
|---|---|
| A | This design and the progress log (docs only) |
| B | Phase 2 + 3: Discord infrastructure, giveaway announcements and participation, the 4 prize types with switches (Bonus shows "available after PR D"), gift-card reservations |
| C | Phase 4 + 5 + 6: tournament announcements, registration, team select, check-in, random host, host links, My Match, private alert threads, warnings, next round, and the approved replacement rules |
| D | Phase 7: Bonus ledger, switches, Bonus prize pools, owner dashboard, adjustments, and the two-step code on the three routes |
| E | Phase 8: the full regression, performance and security report |

Each PR keeps `npm run verify` green and documents its progress in `PROGRESS.md`.

---

## 12. Questions for the owner

Section 12 is in `PROGRESS.md` and in the chat message that came with this PR. Each question there has a recommended answer.
