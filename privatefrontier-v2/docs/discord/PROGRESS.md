# Discord / tournament / owner-finance project: progress log

This file is for any Claude session that continues the work. The design is in `DESIGN.md`.

The owner's standing rules:
- No merge, deploy, production setting change, live balance change or live Discord message without explicit approval.
- No DMs for tournament matches.
- No unbacked cash obligations.
- No second engine.
- Identity comes from Discord IDs.
- Questions go at the end of a message.

| Phase | State | PR | Notes |
|---|---|---|---|
| 1 Audit and design | **Done, owner answered every question (2026-10-10)** | A (docs, #74) | `DESIGN.md`, decisions below |
| 2 Discord infrastructure | **Built, tests pass, waiting for review** | B | `lib/discord.js`, bot `src/sync/*` |
| 3 Giveaways (4 prize types) | **Built, tests pass, waiting for review** (Bonus type waits for Phase 7) | B | `lib/giveaways.js`, `lib/giftshop.js` |
| 4 Tournaments (announce, register, check-in) | **Built, tests pass, waiting for review** | C | `lib/discordTournaments.js` |
| 5 Host, links, My Match, alert threads | **Built, tests pass, waiting for review** | C | random host in `createTournamentMatch`, bot `src/sync/alerts.js` |
| 6 Warnings, next round, replacement | **Built, tests pass, waiting for review** | C | `replaceMissingSide`, `scanAlerts` |
| 7 Bonus ledger, switches, dashboard, adjustments | Not started | D | Unblocked |
| 8 Verification | Not started | E | |

## Owner decisions (2026-10-10, answered in chat; these override DESIGN.md where they differ)

| # | Decision |
|---|---|
| 1 | **Final (changed 2026-10-10 after the independent review):** no valid replacement → the pairing stays in **manual staff review** with no time limit. Nothing is decided automatically and no deadline restarts; staff decide on the tournament page. (Earlier answer was 5 minutes, then the forfeit.) |
| 2 | Replacement rules approved as in DESIGN §6.3, **including the new reserve list** (single elimination round 1 only). |
| 3 | A replaced no-show is out of the tournament (`no_show`, no prize). |
| 4 | **Host posts no link: alert staff only** (after 7 minutes since October 2026; was 3). The host never changes. |
| 5 | Only Roblox private-server links, and the place ID must match the game's place ID once one is set in Admin → Games. **Final (changed 2026-10-10):** each game has a Roblox Universe ID and Place IDs (Admin → Platform → Games) that Roblox itself confirms (public place → universe lookup, run by the server tick). A tournament host link is accepted only as `roblox.com/games/<placeId>…?privateServerLinkCode=<code>` for a confirmed place; every host's own code works. Share links (`/share?code=…&type=Server`) are refused with instructions, because Roblox resolves them only for a signed-in Roblox account. Nothing is accepted until the game is confirmed. |
| 6 | Private alert threads go **in the tournament channel `1558381305996124212`** (owner confirmed it is a normal text channel). **Each alert shows a live "disappears" timer and is deleted 15 minutes after it is sent**; the thread itself stays and is reused. |
| 7 | Stop **all** tournament DMs; tournament reminders go to the alert thread (and the website). |
| 8 | Stop giveaway-winner DMs. |
| 9 | **Website tournament sign-up also requires a linked Roblox account** (change to existing behaviour, approved). |
| 10 | When Discord posting is switched on, open giveaways and tournaments are posted too. |
| 11 | Bonus Tokens: shown as "Bonus Tokens"; separate ledger; players follow the global switch (global starts OFF); **allowed: cosmetics, stickers, profile tools (NOT VIP)**; player picks "Pay with Bonus Tokens", never mixed; owner-only Bonus prizes with an optional monthly cap. |
| 12 | Bonus matches: later, not in this project. |
| 13 | Backed-Token debit takes what is there, the rest is recorded as owed (no negative balance). 30-day appeals via a support ticket. Real-Money debits built but locked off. The 3 routes get a two-step code. |
| 14 | Gift card giveaways: no Token reservation, up to 5 cards per winner. **Final (changed 2026-10-10):** direct Discord entry when every check passes from verified account data; otherwise a private Complete Entry on TokenBlox answer. (Earlier answer: website entry only.) |
| 15 | Real-Money giveaways: build, funded up front, normal winner hold, locked while real money is off. **Final (changed 2026-10-10):** direct Discord entry under the same rule as decision 14, with every residence/country/real-money check. (Earlier answer: website entry only.) |
| 15b | Giveaway draw (answered 2026-10-10): VIP and a linked Roblox account are checked again at the draw, the rule is shown before entering, and ineligible entrants are left out before the random selection. Stored location: 24-hour freshness and 7-day country-change rules approved; every other real-money eligibility and residence check stays. |
| 16 | Real Token giveaways stay staff + budget; Bonus, Real Money and Gift Card giveaways are owner only. |
| 17 | The bot runs as a Railway service. First live posts go to a **private test channel** the owner makes, only after approval. |

## Original questions (kept for reference)

Each question has a recommended answer. The owner may reply "use your recommendations" or answer by number.

**Tournaments**
1. **No legitimate replacement:** pause the pairing for staff, or keep today's automatic forfeit (the ready side wins)?
   *Recommended:* pause for staff for up to 5 minutes. If no staff member acts, apply today's forfeit, so a tournament never stalls.
2. **Replacement rules per format** (`DESIGN.md` §6.3):
   - single elimination: round 1 from a new reserve list only;
   - double elimination / Swiss: this stage's bye holder only;
   - round robin / groups / playoff bracket: no replacement;
   - ladder: re-queue the ready player at the front.

   *Recommended:* approve as written, including the new **reserve list** (players who register after the event is full and check in).
3. **The replaced no-show:** out of the event (`no_show`, no prize). *Recommended:* yes.
4. **Host posts no Roblox link:** *Recommended:* after 3 minutes without a link, hosting passes once to the other side (shown everywhere); after 3 more minutes, staff are alerted. The ready deadline itself never changes.
5. **Link check:** accept only Roblox private-server links (`/games/<id>?privateServerLinkCode=` or `/share?code=…&type=Server`). Should each game's Roblox place ID be required to match? *Recommended:* yes. You add the place ID per game in Admin → Platform → Games; until then any game is accepted.

**Discord**

6. **Private alerts:** one private thread per player, opt-in, reused, auto-archived after 7 days, @mention in every alert. Staff with Manage Threads can also see them.
   - Which parent channel? *Recommended:* a new text channel **#match-alerts**. The tournament channel stays clean, and if it is an Announcement channel Discord does not allow private threads there.
   - The bot needs these permissions there: Create Private Threads, Send Messages in Threads, Manage Threads.
7. **Tournament DMs:** today "starting soon / check-in open / started / delayed" go out as DMs. *Recommended:* stop all tournament DMs and send them to the alert thread instead. Website notifications stay.
8. **Giveaway winner DMs:** today they are DMs (`tip_received`). *Recommended:* stop them; winners see the result on the website and in the edited announcement (and in their alert thread if they set one up).
9. **Roblox check:** a verified Roblox account is required for Discord entry and registration only; the website rules are unchanged. The spec says this. *Confirm:* should tournaments on the **website** now require Roblox too? *Recommended:* yes, for consistency (it's a change, so it's your call).
10. **Go-live:** the code ships with Discord posting **OFF**. When you turn it on, should open giveaways and tournaments that already exist be posted? *Recommended:* yes, open ones only.

**Bonus Tokens (promotional)**

11. Design in `DESIGN.md` §7:
    - (a) players see the name **"Bonus Tokens"**;
    - (b) a separate ledger, never added to the Token or cash totals;
    - (c) the per-player default **follows the global switch**, and the global switch starts OFF;
    - (d) permitted categories: cosmetics, stickers, profile tools, VIP. Never gift cards, tips, cash, withdrawals or match stakes;
    - (e) the player picks "Pay with Bonus Tokens" explicitly, and a purchase is never part Bonus and part Tokens;
    - (f) only the owner can create Bonus-prize giveaways and tournaments;
    - (g) a monthly issuance cap that the owner sets (blank = no cap).

    *Recommended:* approve (a) to (g).
12. **"Bonus matches"** (entry and prize both in Bonus Tokens): build now or later? *Recommended:* later; not needed for the rest.

**Adjustments**

13. **Backed-Token debit when the player has already spent the Tokens:** take what is there and record the rest as owed (never a negative balance). Appeals go through a support ticket linked to the adjustment and are open for 30 days. Real-Money debits are built but locked off.
    - Also: add a fresh two-step code to the staff grant, legacy removal and decision reversal routes.

    *Recommended:* approve both.

**Giveaway prize types**

14. **Gift-card giveaways:**
    - (a) The code is inventory the business already owns, so no Tokens are reserved; analytics records the face value given away.
    - (b) Entry happens on the website, because the card's regions need a verified location. The Discord Participate button answers "Enter this one on TokenBlox".
    - (c) Up to 5 cards per winner.

    *Recommended:* approve.
15. **Real-Money giveaways:**
    - funded from business funds before opening;
    - winnings go to the normal winner hold;
    - entry on the website only, with a new country feature blocked everywhere by default;
    - the switch cannot be turned on while real money is off.

    *Recommended:* approve (it stays dormant until you enable real money).
16. **Who can create each prize type:** Real Tokens as today (`giveaways` permission, staff use their budget); Bonus, Real Money and Gift Card are owner only. *Recommended:* approve.

**Setup**

17. **Bot hosting and first run:**
    - Where does the bot run in production (a Railway service?).
    - Do you have a private test channel or server where we can do the first supervised live post? Nothing will be posted until you say so.

## Log
- 2026-10-10: Phase 1 audit (bot, giveaways, gift store, tournaments, finance) and design written. No code changes.
- 2026-10-10: Owner answered all 17 questions (table above). Phase 2 starts next.
- 2026-10-10: Phases 2 + 3 built (PR B):
  - Website: `lib/discord.js` (settings Off/Test/Live, giveaway embed, outbox with lease + hash + 10 s debounce, link/edited/missing/failed, private button answers), bot API routes in `server.js` (`/api/bot/discord/*`, Discord block on the support outbox poll), owner panel Admin → Platform → Discord.
  - Giveaways: prize types tokens/bonus/cash/giftcard with owner switches (`settings.giveaways.prizeTypes`), staff mint limit check, Real Money via `reserved:giveaway:<id>` → winner cash hold, gift cards via code reservations (`giftshop.reserveCodes/releaseCodes/giveReservedCode`, owner swap / fulfil by hand), winner notices are `giveaway_won` (no DM), website entry for cash/gift card checks location, new country feature `giveaway_cash` (blocked by default).
  - Bot: `src/sync/announcements.js`, `src/sync/interactions.js`, wired in `src/index.js`; tests `privatefrontier-bot/test/discord-e2e.js` with `test/mock-discord.js`.
  - Tests: `npm run test:discord` (94 checks), `npm run test:discord-e2e` (26 checks, real server + mock Discord).
  - Bonus Token giveaways stay locked until the Bonus ledger (`lib/promo.js`, Phase 7) exists: `giveaways.bonusReady()`.
- 2026-10-10: Phases 4–6 built (PR C):
  - Random host: `createTournamentMatch` stores `hostSide` / `hostUserId` / `hostSelectedAt` (crypto.randomInt, never re-picked; creatorId and bracket order unchanged). Host-server route accepts `m.hostUserId || m.creatorId`; tournament links must be private-server links (`tournamentServerUrl` in `lib/v9.js`) and match the game's `robloxPlaceId` (Admin → Platform → Games) when set. Match room shows the host box for tournament matches with a host. `hostLinkWatch` (tick) alerts staff once after 7 minutes without a link (decision 4; 3 minutes until October 2026).
  - Replacement (decisions 1–3) in `lib/tournaments.js`: reserve list (`tournament.reserves`, `joinReserve` / `leaveReserve`, check-in through `checkInEntrant`, max 8, single elimination only, released after round 1), `replacementFor` / `replaceMissingSide` (SE round 1 reserve, DE bye holder, Swiss bye holder with bye points removed), ladder no-show re-queues the ready side (`pairLadderFront`); otherwise `staff_review` (originally 5 minutes then the forfeit; replaced by the final decision: manual review with no time limit). The missing side becomes `no_show`. Routes `/tournaments/:id/reserve(/leave)`.
  - Roblox required for every tournament player when Roblox linking is on (`robloxMissing`, decision 9).
  - Discord: `lib/discordTournaments.js` (announcement, Join / team picker / reserve / Check In / My Tournament Match / Refresh / alerts setup+off answers), `KINDS.tournament` in `lib/discord.js`. Alerts: `db.discordAlerts` records made by `scanAlerts` (tick) — match ready / next round, Roblox link posted, 5/2/1 warnings (only the newest after an outage), tournament notices — checked again by `stillValid`, delivered to the player's private thread with an @mention, deleted 15 minutes later (`alertDeletes`). `dmWorthy` in `server.js` no longer DMs tournament notices or anything about a tournament match (decisions 7, 8).
  - Bot: `src/sync/alerts.js` (private thread create/delete, alerts send/delete); tests `test/discord-tournament-e2e.js`.
  - Tests: `npm run test:discord-tournaments` (83 checks), `npm run test:discord-e2e` (26 + 18 checks). `scripts/tournament-smoke.js` updated for the 5-minute staff pause.
- 2026-10-10: Phase 7 built (PR D):
  - **Bonus Tokens (`lib/promo.js`, decisions 11a–g):**
    - Their own ledger, `db.promoLedger`: an HMAC seal chain under `security.derivedKey('promo-ledger-v1')`, never below zero, one use per `idemKey`.
    - Never in the Token ledger, its pools, the journal, revenue or Real Money.
    - **Not mirrored to PostgreSQL:** the Bonus ledger lives in the main JSON data, like other non-money records.
    - Owner rules in `settings.finance.promotional`: the spending switch (off by default), the categories (cosmetics / stickers / profile tools) and an optional monthly cap.
    - The cap counts Bonus Tokens paid in the last 30 days plus open promises, and is checked when a prize is promised, never at payout.
    - Per-player switch `user.promoSpending.mode` (follow / enabled / disabled). Turning the global switch off overrides it.
    - Every change is logged in `finance.promoPolicyLog` and the audit log.
    - `promo.integrityIssues` is part of `security.integrityCheck`.
  - **Spending:**
    - `economy.sell` with `payWith: 'bonus'` pays the full price from Bonus Tokens and is never mixed.
    - The category comes from the sku. VIP, gifts, gift cards and anything else are refused.
    - No revenue or journal entries are written; refunds return Bonus Tokens.
    - Shop forms offer "Pay with Bonus Tokens" (`purchaseExtras`), and the wallet shows a Bonus bar with spendable / restricted amounts and the reason.
    - "Insufficient spendable Tokens" messages point to the Bonus Tokens, or say why they can't be used.
  - **Bonus prizes:**
    - Bonus giveaways are owner only, with the owner switch (`bonusReady()` is now true).
    - Tournament `prizeType: 'bonus'` (settings form, owner only through `fundPrize`) pays with `promo.credit`, one `idemKey` per winner and place.
  - **Adjustments (`lib/adjustments.js`, decision 13):**
    - Owner only, behind a fresh two-step code, with 8 reasons. Evidence is required for fraud, payment and refund reasons. The owner types the confirmation sentence, and each form has a one-time `requestKey`.
    - Every adjustment records before / after, who and why. The player is told and gets `/wallet/adjustments/:id`, with an appeal through a support ticket for 30 days.
    - Bonus Tokens can be credited or debited, never below zero.
    - Backed Token credit is an owner grant from business funds (the normal grant delay and second-approver rules apply). Backed Token debit takes what is left (`revenue:corrections`) and records the rest in `finance.receivables`.
    - Real Money credit is a cash grant, only while real money is on. Real Money debit is **locked**.
    - Reversal writes the opposite adjustment. A backed debit is returned exactly and its receivable cancelled. A reversal that would leave a debt is refused.
  - **Owner pages (`lib/playerFinancehtml.js`):**
    - Admin → Finance → Players (`/admin/finance/players`, `/admin/finance/players/:id`) show search, every balance type separately, the Bonus rules, the player switch, the adjustment form with history and reversal, winnings, purchases, withdrawals and both transaction lists.
    - POST routes sit in `lib/financeRoutes.js` behind owner + fresh code.
  - **Two-step codes for staff:**
    - `/admin/finance/mfa/*` now works for every staff member, and `/admin/finance/two-step` is the staff page.
    - A fresh code is now required for:
      - the staff budget grant (`/admin/users/:id/grant`);
      - the owner's legacy Token removal (`/admin/users/:id/tokens`);
      - owner decision changes that move Tokens or money (`MONEY_REVERSALS` in `lib/v9.js`);
      - the owner's changes to finished matches in Admin → Matches.
    - Other decision changes (bans, cosmetics, names) do not need a code.
  - **Tests:**
    - `npm run test:promo` (120 checks, including HTTP).
    - `site-smoke`, `workflow-smoke` and `ledger-key-smoke` were updated so the owner or Mod sets up a two-step code before those actions.
- 2026-10-10: Owner's final decisions after the independent review (PR B part):
  - Decision 3: gift card and Real-Money giveaways can be entered from Discord.
    - `location.checkStored` gives the country TokenBlox verified on the player's own website visits.
    - It counts only if it was seen in the last 24 h (`STORED_MAX_AGE_MS`, **needs owner approval**), belongs to the linked Roblox account, has not changed in 7 days and matches the declared residence; a staff override also counts.
    - `countries.blockMessage(..., { storedCountry })` applies the unchanged money rules to that country.
    - Otherwise Discord answers privately with **Complete Entry on TokenBlox**, and the player is not entered.
    - Gift cards that work everywhere need no location, as on the website.
  - Fixed: a gift card giveaway whose card was deleted no longer accepts entries.
  - Tests: `discord-giveaways-smoke` (113 checks) and bot `discord-e2e` (30 checks). They cover direct entry, failed eligibility, missing, stale, changed and mismatched locations, overrides, real money off, and concurrent Discord + website entries.
- 2026-10-10: Independent review fixes (PR D part):
  - Reversal bug: reversing a backed credit could write the debit, a receivable, audit rows and a notice before refusing. Now:
    - `adjustments.reverse` validates everything first;
    - writes run in `atomically()`, which restores all of them if anything throws;
    - duplicate and concurrent reversals apply once.
  - Notices: waiting or approval-needing credits no longer say "added". Players are told pending, waiting for approval, approved, added (after the credit is recorded), cancelled or not approved.
  - Decision 6: `BONUS_LEDGER_POSTGRES_PLAN.md` holds the risk review and the migration plan. **Plan only.** Approved in principle on 2026-10-10 with synthetic data only; the rollback plan was strengthened (section 4a) and must be reviewed before implementation or any production migration.
  - Tests: `promo-smoke` (151 checks).
- 2026-10-10: Fixes after the independent review and the Discord verification sweep (PR B and PR C parts):
  - CI failure (`match-ready alert mentions the player`): a notice from before the alert opt-in was sent when registration, opt-in and thread creation fell in the same millisecond. Fixed with `discordAlerts.noticeFloorId`; the test forces the same-millisecond case.
  - Decision 4 (final): no replacement → `staff_review` with no time limit. No automatic forfeit, no deadline restart. The pending case is flagged and tagged on the tournament page.
  - Decision 5: tests prove the missing-link alert keeps the host, deadline, status and bracket, and that a 2v2 host is the picked team's captain.
  - Alerts:
    - lost "sent" confirmations no longer cause duplicate or never-deleted alerts (alert id in the footer, the bot finds its own copy);
    - a replacement gives one alert, not two;
    - turning alerts off during thread setup stays off;
    - setting up during a pending delete keeps one thread;
    - thread deletes are leased.
  - Giveaways: a player restricted after entering is not drawn. A Discord outbox error never stops support sync.
  - Tests:
    - `discord-tournaments-smoke` (131 checks);
    - `discord-giveaways-smoke` (114);
    - bot `discord-e2e` (30);
    - `discord-tournament-e2e` (21).
- **Open, needs owner decision (not changed):**
  - Auto-start tournament matches and late joiners can still be won by an unanswered no-show claim (`applyDeadlines` in `lib/v9.js`). This is the existing Piece 10C rule, which is player-started, with an "I'm here" answer window. It is a different case from the replacement fallback.
  - ~~Threads made in Test mode stay under the test channel after going Live~~ Resolved 2026-10-10: they move to the live tournament channel by themselves (no new setup, old thread deleted, no repeated notices or mentions); tested in `discord-tournaments-smoke` §16 and the bot e2e §9 (restart, refusals, lost confirmations).
  - ~~Roblox `/share?code=…&type=Server` links cannot be checked~~ Resolved 2026-10-10: share links are refused for tournaments (Roblox's resolve endpoint needs a signed-in Roblox account); `/games/<id>` links are checked against the Roblox-confirmed places (`lib/robloxGames.js`).
  - A private alert thread made in test mode stays under the test channel after switching to live. Players who can't see that channel would need to set up alerts again.

