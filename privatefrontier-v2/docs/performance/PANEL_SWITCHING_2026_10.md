# Panel switching, October 2026

The owner reported that switching between panels, pages and tabs on tokenblox.site felt very
laggy, and asked for a more visible opening fade. This is what was measured, what caused the lag,
what changed, and what is still slow.

## How it was measured

- **Live site, read-only:** Chromium on tokenblox.site as a guest (desktop, and a phone with a
  4× slower CPU), switching between Tournaments and Leaderboard. Each switch took 175–296 ms. The
  server answer alone took about 130–150 ms (Cloudflare edge to the Railway origin, TLS excluded).
  `/healthz` is 11 bytes and took the same time, so this delay is the network, not page rendering.
- **Locally, `scripts/perf/switch.js`:** the real server on the preview dummy data. Chromium,
  driven with real mouse and touch input (the pointer rests on the link, then a ~90 ms press),
  switches through every main player panel and every staff panel, 3 laps:
  - Player: Home, Matches, Tournaments, Support, Wallet, Shop, Profile, a live match room, a
    support ticket, Leaderboard, History and Settings.
  - Staff: Admin home, Players, Matches, Disputes, Support, Tournaments, Gift cards, Gift store,
    Shop, Platform, Roles, Activity, Audit, Security, Finance, Analytics and Countries.

  It runs on a desktop (1440 × 900) and a phone (390 × 844, touch, 4× slower CPU), once with no
  network delay and once with 130 ms added to every request (`--latency 130`, the live round trip).
  It also makes 100 rapid switches and compares JS heap, DOM nodes, event listeners and documents.
  "Before" is `main` at 0f95576; "after" is this branch. Same machine, same code for the
  measurement, run one after the other with nothing else running.
- Per-interaction traces (Chromium tracing, selector statistics, forced style/layout timing)
  explained each slow case.

## Causes found

1. **No response to a click until the next page had arrived.**
   - The in-place loader started fetching on `click` (after the button is released) and showed
     nothing until the new page was in. The loading bar only appears after 450 ms, which is the
     owner's earlier request against a flashing blue line.
   - On the live site that is the whole round trip plus rendering: 175–300 ms on a desktop,
     400–700 ms on a phone. That is what reads as "frozen".
2. **Full page reloads for the most used rooms.**
   - Opening a match room, a support ticket or Admin → Disputes, and leaving them again, reloaded
     the whole page (about 500 ms locally, more live).
   - Their page scripts polled forever and set reload timers, so they were marked "needs a normal
     load".
3. **Heavy pages take long to lay out on a phone.**
   - Admin → Countries is about 4,900 elements (250 countries × 9 settings): about 0.5 s on a
     desktop and 2.6 s on the phone profile.
   - Admin → Players, Shop and Gift store are about 1 s on the phone profile.
   - This is page size: style and layout of thousands of elements in one go.

Checked and **not** a cause (measured, so left alone):
- **Memory, listeners and documents:** flat after 100 switches; no leak, no growing background
  work.
- **Server rendering:** p50 3–12 ms per page locally.
- **Repeated or duplicate requests on desktop:** none.
- **Rebuilding the sidebar, top bar and footer on every switch:** keeping them in place was tried
  and measured, and changed nothing beyond noise, so it was removed again.
- **Stylesheet rules:** `body *::before`, `:has()` rules and animations were swapped out one at a
  time, and each changed full-recalc time by less than run-to-run noise.
- **Desktop scroll stutter in the test browser:** comes from software rendering in the headless
  container (no GPU), not from the page.

## What changed

- **Instant response to a press** (`public/app.js`):
  - A mouse press already starts loading a read-only page (the same allowlist as hover prefetch,
    checked again on the server).
  - The pressed sidebar, phone-menu or staff-menu entry turns current at once; any other link dims
    slightly (`a.is-opening`).
  - If the press is not followed by a page load, everything goes back. A touch does the same on
    the tap.
  - No loading screen: the loading bar keeps its 450 ms delay.
- **Match rooms, support tickets and Admin → Disputes open in place:**
  - Their scripts stop their polls, reload timers and document listeners on `pf:leave`
    (`lib/v9html.js`, `lib/disputeshtml.js`).
  - The loader no longer skips them; it still skips their files and actions.
  - `npm run test:softnav` checks that they open and close in place, and that polling stops after
    leaving.
- **Hover/press prefetch:** read-only pages added after checking their handlers: Home
  (`/dashboard`), Gift cards and Admin → Gift card store (`lib/prefetch.js`, the same list in
  `app.js`). Teams and Disputes stay out: opening them changes data.
- **Opening fade (owner request):**
  - 300 ms, an 8 px rise, `cubic-bezier(.22,1,.36,1)`, on pages, pop-ups and menus.
  - Desktop only, off with reduced motion, never on tabs, filters or live updates.
  - Nothing waits for it: the content is in place from the first frame.
  - `npm run test:fade` checks the exact timing.

## Before → after


#### Desktop (1440×900), no network delay

| Switch | Page shown, before → after (ms) | First visible response, before → after (ms) | Full reloads before |
|---|---|---|---|
| player: / → /matches | 158 → 164 | 18 → 12 | 0/3 |
| player: /matches → /tournaments | 138 → 140 | 138 → 18 | 0/3 |
| player: /tournaments → /support | 138 → 130 | 138 → 9 | 0/3 |
| player: /support → /wallet | 132 → 146 | 132 → 11 | 0/3 |
| player: /wallet → /shop | 145 → 139 | 145 → 9 | 0/3 |
| player: /shop → /profile | 151 → 157 | 151 → 19 | 0/3 |
| player: /profile → /matches/mat_* | 526 → 171 | 526 → 21 | 3/3 |
| player: /matches/mat_* → /matches | 485 → 136 | 485 → 136 | 3/3 |
| player: /matches → /support | 132 → 139 | 132 → 18 | 0/3 |
| player: /support → /support/sup_* | 442 → 163 | 442 → 24 | 3/3 |
| player: /support/sup_* → /support | 484 → 135 | 484 → 135 | 3/3 |
| player: /support → /leaderboard | 137 → 144 | 137 → 10 | 0/3 |
| player: /leaderboard → /history | 133 → 135 | 133 → 11 | 0/3 |
| player: /history → /settings | 144 → 140 | 144 → 16 | 0/3 |
| player: /settings → /matches | 142 → 143 | 142 → 14 | 0/3 |
| admin: /admin → /admin/players | 191 → 157 | 191 → 16 | 0/3 |
| admin: /admin/players → /admin/matches | 156 → 157 | 156 → 17 | 0/3 |
| admin: /admin/matches → /admin/disputes | 485 → 151 | 485 → 17 | 3/3 |
| admin: /admin/disputes → /admin/support | 498 → 130 | 498 → 13 | 3/3 |
| admin: /admin/support → /admin/tournaments | 151 → 152 | 151 → 12 | 0/3 |
| admin: /admin/tournaments → /admin/gift-cards | 144 → 139 | 144 → 13 | 0/3 |
| admin: /admin/gift-cards → /admin/gift-store | 205 → 233 | 205 → 17 | 0/3 |
| admin: /admin/gift-store → /admin/shop | 316 → 342 | 316 → 22 | 0/3 |
| admin: /admin/shop → /admin/platform | 178 → 195 | 178 → 56 | 0/3 |
| admin: /admin/platform → /admin/roles | 146 → 146 | 146 → 24 | 0/3 |
| admin: /admin/roles → /admin/activity | 184 → 203 | 184 → 12 | 0/3 |
| admin: /admin/activity → /admin/audit | 153 → 168 | 153 → 16 | 0/3 |
| admin: /admin/audit → /admin/security | 141 → 141 | 141 → 20 | 0/3 |
| admin: /admin/security → /admin/finance | 165 → 195 | 165 → 20 | 0/3 |
| admin: /admin/finance → /admin/analytics | 141 → 143 | 141 → 12 | 0/3 |
| admin: /admin/analytics → /admin/countries | 548 → 666 | 548 → 14 | 0/3 |
| admin: /admin/countries → /admin | 172 → 184 | 172 → 184 | 0/3 |
| **All (96 switches)** | median 159 → 156, slowest 10% 498 → 203 | median 159 → 17, slowest 10% 498 → 57 | 18 → 0 |

#### Phone (390×844, 4× slower CPU), no network delay

| Switch | Page shown, before → after (ms) | First visible response, before → after (ms) | Full reloads before |
|---|---|---|---|
| player: / → /matches | 280 → 258 | 280 → 193 | 0/3 |
| player: /matches → /tournaments | 333 → 316 | 333 → 122 | 0/3 |
| player: /tournaments → /support | 220 → 434 | 220 → 188 | 0/3 |
| player: /support → /wallet | 342 → 272 | 342 → 91 | 0/3 |
| player: /wallet → /shop | 400 → 353 | 400 → 53 | 0/3 |
| player: /shop → /profile | 349 → 349 | 349 → 117 | 0/3 |
| player: /profile → /matches/mat_* | 895 → 337 | 895 → 84 | 3/3 |
| player: /matches/mat_* → /matches | 400 → 301 | 400 → 136 | 3/3 |
| player: /matches → /support | 314 → 240 | 314 → 230 | 0/3 |
| player: /support → /support/sup_* | 288 → 343 | 288 → 99 | 3/3 |
| player: /support/sup_* → /support | 397 → 275 | 397 → 132 | 3/3 |
| player: /support → /leaderboard | 352 → 266 | 352 → 129 | 0/3 |
| player: /leaderboard → /history | 289 → 237 | 289 → 97 | 0/3 |
| player: /history → /settings | 340 → 235 | 340 → 69 | 0/3 |
| player: /settings → /matches | 329 → 403 | 329 → 145 | 0/3 |
| admin: /admin → /admin/players | 1362 → 1518 | 1362 → 78 | 0/3 |
| admin: /admin/players → /admin/matches | 481 → 391 | 481 → 103 | 0/3 |
| admin: /admin/matches → /admin/disputes | 410 → 230 | 410 → 53 | 3/3 |
| admin: /admin/disputes → /admin/support | 376 → 237 | 376 → 75 | 3/3 |
| admin: /admin/support → /admin/tournaments | 407 → 401 | 407 → 75 | 0/3 |
| admin: /admin/tournaments → /admin/gift-cards | 279 → 396 | 278 → 144 | 0/3 |
| admin: /admin/gift-cards → /admin/gift-store | 722 → 783 | 676 → 182 | 0/3 |
| admin: /admin/gift-store → /admin/shop | 1191 → 1475 | 1191 → 223 | 0/3 |
| admin: /admin/shop → /admin/platform | 1145 → 1006 | 1145 → 559 | 0/3 |
| admin: /admin/platform → /admin/roles | 518 → 627 | 518 → 190 | 0/3 |
| admin: /admin/roles → /admin/activity | 577 → 565 | 577 → 169 | 0/3 |
| admin: /admin/activity → /admin/audit | 693 → 627 | 693 → 287 | 0/3 |
| admin: /admin/audit → /admin/security | 410 → 456 | 410 → 166 | 0/3 |
| admin: /admin/security → /admin/finance | 563 → 651 | 563 → 182 | 0/3 |
| admin: /admin/finance → /admin/analytics | 356 → 375 | 349 → 155 | 0/3 |
| admin: /admin/analytics → /admin/countries | 2630 → 2657 | 2630 → 95 | 0/3 |
| admin: /admin/countries → /admin | 460 → 498 | 460 → 216 | 0/3 |
| **All (96 switches)** | median 400 → 396, slowest 10% 1145 → 1088 | median 400 → 127, slowest 10% 1145 → 389 | 18 → 0 |

#### Desktop (1440×900), 130 ms network delay (live-like)

| Switch | Page shown, before → after (ms) | First visible response, before → after (ms) | Full reloads before |
|---|---|---|---|
| player: / → /matches | 284 → 282 | 21 → 17 | 0/3 |
| player: /matches → /tournaments | 137 → 141 | 137 → 9 | 0/3 |
| player: /tournaments → /support | 145 → 139 | 145 → 22 | 0/3 |
| player: /support → /wallet | 133 → 149 | 133 → 17 | 0/3 |
| player: /wallet → /shop | 164 → 151 | 163 → 15 | 0/3 |
| player: /shop → /profile | 153 → 149 | 153 → 7 | 0/3 |
| player: /profile → /matches/mat_* | 677 → 291 | 677 → 8 | 3/3 |
| player: /matches/mat_* → /matches | 703 → 135 | 703 → 135 | 3/3 |
| player: /matches → /support | 138 → 131 | 138 → 11 | 0/3 |
| player: /support → /support/sup_* | 632 → 275 | 632 → 13 | 3/3 |
| player: /support/sup_* → /support | 650 → 129 | 650 → 129 | 3/3 |
| player: /support → /leaderboard | 159 → 133 | 159 → 8 | 0/3 |
| player: /leaderboard → /history | 128 → 134 | 128 → 13 | 0/3 |
| player: /history → /settings | 141 → 150 | 140 → 21 | 0/3 |
| player: /settings → /matches | 139 → 143 | 139 → 18 | 0/3 |
| admin: /admin → /admin/players | 193 → 176 | 193 → 12 | 0/3 |
| admin: /admin/players → /admin/matches | 169 → 162 | 169 → 13 | 0/3 |
| admin: /admin/matches → /admin/disputes | 755 → 278 | 755 → 15 | 3/3 |
| admin: /admin/disputes → /admin/support | 684 → 128 | 684 → 16 | 3/3 |
| admin: /admin/support → /admin/tournaments | 172 → 154 | 172 → 7 | 0/3 |
| admin: /admin/tournaments → /admin/gift-cards | 141 → 145 | 141 → 13 | 0/3 |
| admin: /admin/gift-cards → /admin/gift-store | 374 → 192 | 374 → 20 | 0/3 |
| admin: /admin/gift-store → /admin/shop | 308 → 271 | 308 → 16 | 0/3 |
| admin: /admin/shop → /admin/platform | 193 → 200 | 193 → 37 | 0/3 |
| admin: /admin/platform → /admin/roles | 160 → 146 | 159 → 16 | 0/3 |
| admin: /admin/roles → /admin/activity | 180 → 188 | 180 → 9 | 0/3 |
| admin: /admin/activity → /admin/audit | 157 → 172 | 157 → 17 | 0/3 |
| admin: /admin/audit → /admin/security | 162 → 137 | 162 → 18 | 0/3 |
| admin: /admin/security → /admin/finance | 180 → 171 | 180 → 11 | 0/3 |
| admin: /admin/finance → /admin/analytics | 150 → 159 | 150 → 17 | 0/3 |
| admin: /admin/analytics → /admin/countries | 743 → 653 | 743 → 11 | 0/3 |
| admin: /admin/countries → /admin | 162 → 166 | 162 → 166 | 0/3 |
| **All (96 switches)** | median 169 → 159, slowest 10% 703 → 286 | median 166 → 16, slowest 10% 703 → 48 | 18 → 0 |

#### Phone (390×844, 4× slower CPU), 130 ms network delay (live-like)

| Switch | Page shown, before → after (ms) | First visible response, before → after (ms) | Full reloads before |
|---|---|---|---|
| player: / → /matches | 338 → 419 | 338 → 147 | 0/3 |
| player: /matches → /tournaments | 415 → 355 | 415 → 96 | 0/3 |
| player: /tournaments → /support | 410 → 360 | 410 → 121 | 0/3 |
| player: /support → /wallet | 390 → 323 | 390 → 128 | 0/3 |
| player: /wallet → /shop | 430 → 444 | 430 → 156 | 0/3 |
| player: /shop → /profile | 412 → 323 | 412 → 69 | 0/3 |
| player: /profile → /matches/mat_* | 1027 → 473 | 1027 → 90 | 3/3 |
| player: /matches/mat_* → /matches | 549 → 338 | 549 → 93 | 3/3 |
| player: /matches → /support | 331 → 246 | 331 → 178 | 0/3 |
| player: /support → /support/sup_* | 464 → 327 | 464 → 76 | 3/3 |
| player: /support/sup_* → /support | 517 → 277 | 517 → 59 | 3/3 |
| player: /support → /leaderboard | 385 → 351 | 385 → 172 | 0/3 |
| player: /leaderboard → /history | 337 → 331 | 337 → 92 | 0/3 |
| player: /history → /settings | 415 → 319 | 415 → 97 | 0/3 |
| player: /settings → /matches | 406 → 277 | 406 → 206 | 0/3 |
| admin: /admin → /admin/players | 1641 → 1387 | 1641 → 81 | 0/3 |
| admin: /admin/players → /admin/matches | 548 → 431 | 548 → 113 | 0/3 |
| admin: /admin/matches → /admin/disputes | 688 → 345 | 688 → 59 | 3/3 |
| admin: /admin/disputes → /admin/support | 477 → 332 | 477 → 89 | 3/3 |
| admin: /admin/support → /admin/tournaments | 526 → 454 | 526 → 81 | 0/3 |
| admin: /admin/tournaments → /admin/gift-cards | 382 → 309 | 382 → 93 | 0/3 |
| admin: /admin/gift-cards → /admin/gift-store | 795 → 612 | 795 → 93 | 0/3 |
| admin: /admin/gift-store → /admin/shop | 1427 → 1120 | 1427 → 137 | 0/3 |
| admin: /admin/shop → /admin/platform | 1109 → 973 | 1109 → 427 | 0/3 |
| admin: /admin/platform → /admin/roles | 596 → 537 | 596 → 120 | 0/3 |
| admin: /admin/roles → /admin/activity | 647 → 660 | 647 → 136 | 0/3 |
| admin: /admin/activity → /admin/audit | 589 → 624 | 589 → 197 | 0/3 |
| admin: /admin/audit → /admin/security | 454 → 364 | 454 → 113 | 0/3 |
| admin: /admin/security → /admin/finance | 583 → 514 | 583 → 81 | 0/3 |
| admin: /admin/finance → /admin/analytics | 389 → 422 | 388 → 131 | 0/3 |
| admin: /admin/analytics → /admin/countries | 2625 → 2533 | 2625 → 106 | 0/3 |
| admin: /admin/countries → /admin | 525 → 451 | 525 → 273 | 0/3 |
| **All (96 switches)** | median 484 → 396, slowest 10% 1177 → 987 | median 484 → 118, slowest 10% 1177 → 421 | 18 → 0 |

"First visible response" is press → the first painted frame that shows the click did
something (the menu entry turned current, the pressed link dimmed, or the new page). "Page
shown" is press → the new page painted. Both include the ~90 ms the button is held down.

Memory after 100 rapid switches (after forced garbage collection):
- **Before:** JS heap 0.8 → 1.3 MB, listeners 115 → 128, documents 1.
- **After:** 0.8 → 1.4 MB, listeners 117 → 130, documents 2.

The numbers are flat between 50 and 100 switches in both, so nothing accumulates. The second
document in "after" is the last match room parsed for its in-place open (before, that page was a
full load), and it does not grow.

## Targets and what is still slow

- **Immediate feedback:** met. 16–17 ms median on desktop and 118–127 ms on the phone profile.
  The rest of the phone time is the 4× slower CPU.
- **100–150 ms page switches:**
  - Met on desktop for common switches locally (130–160 ms, including the press itself).
  - On the live site every switch also waits for the network (about 130–150 ms per request from
    Cloudflare to the origin), so a switch that has not been prefetched cannot be faster than
    that.
  - Hovering (mouse) and pressing (mouse and touch) now start the request earlier, which hides
    part of it.
  - Cutting it further needs the origin closer to the edge or cached pages; that is an
    infrastructure change, not done here.
- **Phone rendering of the biggest staff pages** (Countries 2.6 s, Players and Shop about 1 s on
  the 4× slower phone profile):
  - Cause: thousands of elements laid out at once. A fixed table layout was tested and did not
    help.
  - Fixing it needs fewer elements on screen (paging or collapsing the country table, shorter
    lists), which changes how those pages look. Not done without the owner's approval.
- **60 FPS:** no long tasks during ordinary switches on desktop. Style and layout of a full page
  on the 4× slower phone profile still take one or two long frames per switch, because of the
  page sizes above.
