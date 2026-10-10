# Running this repo in the Base44 sandbox

Two npm packages live side by side: `privatefrontier-v2` (the website, a plain Node
HTTP server with JSON storage) and `privatefrontier-bot` (the Discord bot).

## Start the environment

```bash
docker compose -f docker-compose.base44.yml up -d --build
```

- **web** (host port 3000) runs `privatefrontier-v2/server.js` from the bind mount with
  `node --watch`, so edits to `server.js` / `lib/**` restart it automatically.
- **ui-preview** (host port 3100) runs the repo's own review harness
  (`privatefrontier-v2/preview/run.js`), which seeds dummy data into a gitignored
  `.preview-sandbox/` copy and offers one-click persona sign-in at `/__preview`.
  Use it to review the Discord-gated pages without Discord credentials.

Dependencies are installed inside the container on startup into named volumes, so the
working tree stays clean. Runtime data (`data/db.json`) also lives in a volume —
the harness never touches it.

## Things that are easy to get wrong

- **Sign-in is Discord-only, but not forced.** Guests see `/` (the public Home page) and can browse
  `/tournaments`, `/tournaments/:id` and `/leaderboard`; one Login button (Discord) sits in the top bar. Without `DISCORD_CLIENT_ID`,
  `DISCORD_CLIENT_SECRET` and `DISCORD_GUILD_ID` the page says Discord login is not
  configured. Being in the Discord server is enough; `DISCORD_VERIFIED_ROLE_ID` is only
  needed when Admin → Platform → Sign-in & matches requires the verified role. There is no local password login: invite-code
  routes (`/access`, `/register`) redirect to `/login`, and invite codes require an
  admin session to create.
- **OAuth does not complete inside the preview iframe.** Discord refuses to be framed,
  so sign-in only works in a real browser tab opened at
  `https://3000-$BASE44_PUBLIC_HOST_SUFFIX/`. That exact callback URL must be listed on
  the Discord application's redirect list; compose passes it as `DISCORD_REDIRECT_URI`
  (override with the same variable if the host changes).
- **User secrets are not in the repo.** They are delivered to `/run/base44/app.env`,
  which compose mounts after the container's own environment, so a value set in the
  Base44 dashboard always wins. Nothing is required for the app to boot.
- **The bot needs a real Discord token** and is profile-gated:
  `docker compose -f docker-compose.base44.yml --profile bot up -d`. It calls the
  website over the compose network (`http://web:3000`) with the shared `BOT_API_KEY`.
- **Healthchecks** probe rendered pages (`/login` for the website, `/__preview` for the
  harness), not just open ports.
- **Startup execs Node directly** (`exec node --watch server.js` for web,
  `exec node preview/run.js` for ui-preview) instead of going through `npm run`.
  Whenever a container is stopped or recreated, npm prints an
  `npm error signal SIGTERM` / `npm error command failed` block — which reads like a
  crash but is only shutdown noise. Running Node as PID 1 exits quietly.

## Frontend design system

All styling is one file, `privatefrontier-v2/public/styles.css`, in layers:
1 tokens, 2 legacy layouts, 3 previous design system, 4 Neon Reef HUD (clipped HUD
panels, telemetry grid, crystal butterflies), then the **Piece 7 readability layer**
(solid panels, 12px minimum text, normal-case buttons, the Token coin `.pf-token-icon`,
match room, create match, history, linked accounts, ranks), then the **Piece 8 TokenBlox
layers** (8A footer/legal/switches, 8B `mr-*` match room and `cm-*` create match, 8C `tb-*`
player card, 8D shop/VIP/tips), then **Piece 9** (9A `mr-fit` one-screen match room, `mr-dock`
tabs, Call staff `mr-reason` cards, `pf-select` drop-downs, `rules-tabs`; 9B `trn-hero`, `td-*`
tournament page and bracket, `tf-*` tournament settings form; 9C sidebar `nav-icon` /
`nav-tone-*` and the top-bar gears), then **Piece 10** (10A every select styled through
`app.js`, number/file/date inputs, red `danger` buttons, yellow → site blue; 10B hidden
opponents, stickers, score row; 10D `role-tag`, staff nav and pages; 10C no-show box; 10E VIP
names, shop tools, giveaways; 10F footer settings search), then **Piece 11** (hidden game badge,
6-column match details, avatar borders with `!important`, header pill avatar, `sec-*` Security page), then **Piece 15** (`tb-buy-*` Buy Tokens shop, Rubik on placeholders/markers/dialogs, equal-width digits), then **Release B** (`gs-*` getting-started guide, then the mobile/tablet fixes found by `npm run perf:mobile`), then **Piece 16** (Wallet pop-up `token-pop`, two-column Wallet `wallet-cols`, gift card store `gc-*`), then **Piece 17** (guest top bar and `discord-login`, `guest-home`, `roblox-banner`, `ob-intro`, the wide match room without the sidebar and its independent scrolling), then **Piece 18** (Match Disputes: role colours, `mr-result-*` Victory/Defeat, `mr-reported`, `mr-attach` and `chat-files`, `dsp-*` Admin → Match Disputes). Later layers win — add new
visual rules at the end of the file, not earlier. Keep grids symmetrical: pick column
counts that divide the number of cards (e.g. 8 profile stats → 4 + 4, 6 leaderboard
tabs → 6 / 3 + 3 / 2 + 2 + 2).

- The only font is **Rubik**, self-hosted in `public/fonts/` as variable woff2 files
  (weights 300–900) split by script: `rubik-latin`, `-latin-ext`, `-hebrew`, `-arabic`,
  `-cyrillic`, `-cyrillic-ext`, from `@fontsource-variable/rubik` 5.2.5 (OFL). They are
  served by a `/fonts/` route in `server.js`, and `layout()` preloads the Latin file.
  `html{font-synthesis-weight:none}` stops the browser from faking a bold.
  Do not reintroduce a webfont CDN link (the old Google Fonts link silently fell back to
  Segoe UI whenever it was slow or blocked) or add a second font family.
- The page shell is built in `lib/html.js` `layout()`: it renders the background layers
  (`.reef-layer`: stylized CSS aurora, `.reef-grid`, `.reef-scan`, three `.bf` butterflies)
  and the footer. Butterfly images come from the design's asset URLs; do not swap them.
- `/styles.css` is served with `max-age=300`, so **bump the `?v=` query on the
  stylesheet link in `layout()` when you change the CSS**, otherwise browsers keep the
  old sheet for five minutes.
- In-place page loads (`public/app.js`, last module): links and GET forms fetch the next page and swap the body (the background layer and nodes marked `data-keep` stay), push the address, then fire `pf:leave` before and `pf:page` after. Anything that binds to page elements must run again on `pf:page` (or use document-level listeners). Page inline scripts are run only when they carry this response's CSP nonce **and** `data-soft`; a `data-soft` script must stop its timers/listeners on `pf:leave`. A page with any other inline script (match room, support thread) loads the normal way, and so does leaving it. Layout scripts carry `data-layout` and never run twice. A changed `styles.css`/`app.js` version, a download, sign-in/out, payments and off-site links load normally (`SKIP` in app.js). Hover loads ahead (`X-PF-Prefetch: 1`) go only to read-only pages; the server answers 503 to any other (`lib/prefetch.js` `READ_ONLY_PAGES`, also for browser `Sec-Purpose` prefetches). Add a page there only if opening it changes nothing. Tests: `npm run test:prefetch` and the site smoke test.
- Admin settings forms (`.economy-controls .identity-fields`): number fields share even rows (`--fields`, set by `public/app.js`), every on/off switch is a full-width row, the save button sits bottom right. Staff quick links (Find a player, Shop settings, Support queue) sit beside the staff search on every admin page and turn blue on their own page (`adminNav('players'|'shop'|'support')`). `layout()` moves the staff bar to the top of every staff page (`staffNavFirst`), so it never moves between pages.
- No cross-document view transitions any more (in-place loads replace them; they also made pages look bigger/smaller while switching). `html{scrollbar-gutter:stable}` keeps short and long pages the same width. `layout()` sets
  `--pf-clock` before the first paint so the floating background continues instead of restarting.
  Do not put `backdrop-filter` on the sidebar or top bar (it re-blurs the moving background every
  frame), and keep page-wide listeners out of per-element setup code (the select styling shares one).
- Motion honours `prefers-reduced-motion`: entrances and the scan sweep switch off, and
  the butterflies keep drifting at half speed (they are an explicit product request).
  Note that the Base44 preview iframe reports *reduce*, so the butterflies there look
  slower than in a normal browser.

## Verify changes

```bash
docker compose -f docker-compose.base44.yml exec -T web npm run verify   # node --check + smoke tests
curl -s -o /dev/null -w '%{http_code}\n' http://localhost:3000/login
```

`npm run verify` covers syntax checks, the V9 store, match disputes, tournament, gift card, admin and
progression smoke tests, and `scripts/site-smoke.js`, which boots the real server on the
preview dummy data in a temporary folder and opens every major page as a guest, a
player (Vortex), a second player (`rival`, Jinx) and an admin, then runs end-to-end
flows (gift card race, custom entry, challenge decline, bot outbox and DM queue). It
needs no network or database and never touches `data/db.json`.

`loadDb()` returns one shared in-memory copy (reloaded only when the file changes) and
`saveDb()` updates it, so concurrent requests never overwrite each other's changes. Do
not clone the db object inside a request and save the clone.

Release B performance rules (measurements and the scaling plan: `privatefrontier-v2/docs/performance/RELEASE_B.md`):
- Never scan a whole list once per player or once per request. Use the lookups in `lib/store.js`:
  `userById`, `balanceOf` (display only; money code keeps `userBalance` / `lib/finance.js`),
  `notificationsOf`, `matchesOf`, `sessionByHash` (used by `findSession`), `openMatches` (unfinished
  matches) and `statsIndex`. Each checks that it still matches its list (same array, length, last
  item) and catches up or rebuilds, so additions made earlier in the same request are seen.
- Site-wide figures (leaderboards, home page totals) go through `snapshot(db, key, maxAgeMs, build)`:
  exact while nothing changed, rebuilt at most every `maxAgeMs` while the site is busy.
- db.json is written without indentation. Every save still writes the whole file, so saves cost
  more as the data grows; that limit and the plan to move off it are in RELEASE_B.md.
- Small writes nobody waits for (notification read marks via `store.markNotificationsRead`, "last
  seen", security events) use `saveSoon(delayMs)`: they ride on the next real
  save, or one delayed save; `saveDb` cancels the pending one. Never `saveDb` just for a read mark.
- Unfinished match statuses: `OPEN_STATUSES` in `lib/store.js`.
- The action queue (`security.serialize`) lets waiting network work run between two actions; the
  front door counts admitted POSTs (`postsAdmitted`, 503 beyond `POST_QUEUE_MAX`, or for player
  actions when the queued wait would pass `POST_WAIT_MAX_MS`, from the recent time per action) and
  skips a queued action whose player already disconnected.
- Between queued actions `serialize` also lets Node take in waiting connections (`handleWaitingIo`,
  counted by `trackConnection`); without it new connections waited behind the whole queue.
- SIGTERM/SIGINT shut the server down gracefully (`shutdown()` in `server.js`, `SHUTDOWN_GRACE_MS`):
  it listens until quiet, then stops with `net.Server` close (Node's http `server.close()` resets
  connections whose request is not read yet), and refuses actions that cannot finish in time (503).
- Versioned `/styles.css?v=` and `/app.js?v=` are cached for a year (ETag + gzip in `serveStatic`);
  pages use `/brand/logo-256.png` (the 1254 px `logo.png` stays for outside links).
- Load, concurrency and recovery tests: `scripts/perf/` (see RELEASE_B.md for how to run them).
  After layout changes run `npm run perf:mobile` (Chromium at 360/390/820/1280 px): it must report
  0 problems (nothing sideways, touch targets ≥ 32 px, text ≥ 11 px). The Release B mobile layer is
  at the end of `styles.css`; small buttons get a bigger touch area with `::after` under
  `@media(pointer:coarse)` instead of growing visibly.

Admin pages live in `lib/adminhtml.js` and share `adminNav()` from `lib/html.js` (on wide screens the sections are a grid: one row up to 10, otherwise two even rows, `--nav-cols`; narrow screens get the drag/wheel/arrow bar from the `[data-scroller]` code in `public/app.js`, where a drag never opens a link); ticket
stages are derived in `lib/support.js` (TokenBlox Bot only knows open / escalated /
resolved); moderation and timed standings are in `lib/moderation.js`; gift cards in
`lib/giftcards.js`. Feature maintenance switches are listed once in
`MAINTENANCE_FEATURES` (`lib/store.js`) and checked with `featurePaused(db, key)`.
Roblox/Twitch OAuth linking is in `lib/connections.js` (switched off until
`ROBLOX_CLIENT_ID`/`ROBLOX_CLIENT_SECRET` or the Twitch pair are set); rating, rank
tiers, reliability and achievements are in `lib/progression.js` (`onMatchSettled` runs
from `settle()` in `lib/v9.js`). Games live in `settings.games`; use `enabledGames(db)`
and `gameName(db, id)` from `lib/store.js`.

Piece 11 protection (Admin → Security, owner-only `security` permission):
- `lib/security.js` holds the client IP logic, the request filter, strikes and blocks, the CSRF origin check, `serialize`, the ledger seal and integrity checker, backups, security events and the staff mint limit.
- `server.js` `frontDoor()` handles every request first. It turns away blocked IPs, runs the filter, refuses cross-site POSTs, and accepts only form, multipart or JSON bodies. It reads POST bodies up front into `req.preReadBody`, which `readRawBody` and `parseMultipart` use, then runs POSTs one at a time. Never await network calls inside a POST handler.
- Client IP comes only from `security.clientIp` (`TRUST_PROXY`). With `cloudflare`, `CF-Connecting-IP` counts only when the `X-TokenBlox-Edge` header matches `CF_EDGE_SECRET`. `isPrivateAddress` includes Railway's 100.64.0.0/10, and such addresses are never stored, banned or compared. Tests: `npm run test:clientip`.
- `appendLedger` refuses non-integer amounts and unknown players, and seals each entry. Never edit ledger entries after writing them. The preview seed strips seals because it shifts dates.
- **Inline scripts:** write them as `<script nonce="${CSP_MARK}">` (from `lib/csp.js`). `send()` swaps in the per-response CSP nonce. No inline `on*=` attributes: use the `data-open-dialog`, `data-close-dialog`, `data-autosubmit` and `data-copy-ref` hooks in `public/app.js`. Put JSON inside scripts through `jsonForScript`.
- **In-place navigation** (`public/app.js`) only counts what the server marks as its own: every page script needs `data-soft` (cleans up on `pf:leave`), `data-page` (the page needs a normal load) or `data-layout`, and the stylesheet and `app.js` tags carry `data-pf-asset`. Cloudflare's JavaScript Detections script (it reuses the page nonce and loads `/cdn-cgi/...`) is ignored, and a Cloudflare challenge answer (`cf-mitigated`) falls back to a normal load. `npm run test:prefetch` refuses unmarked script tags; `npm run test:softnav` clicks through the sections in Chromium behind a Cloudflare stand-in.
- Sessions store `tokenHash` only (`findSession`). Settings live in `db.settings.security`.
- Tests: `npm run test:security`, and the Piece 11 flow in `scripts/site-smoke.js`.

Security audit (October 2026) rules, tests in `npm run test:hardening` and `scripts/site-smoke.js`:
- POST front door (`server.js` frontDoor): the one-at-a-time queue is capped (`POST_QUEUE_MAX`), each player or network may have only a few POSTs waiting (`POSTS_PER_CLIENT`, uploads `UPLOADS_PER_CLIENT`, bot/webhooks higher), multipart bodies are read only for a signed-in session, idle sockets close after 60 s (`server.timeout`), request budgets are keyed by `security.networkKey` (an IPv6 /64 is one budget), and security events from refused requests are saved at most every 3 s (`noteEvent`; `PF_EVENT_SAVE_MS` shortens it in tests only).
- Pages that list many players (leaderboard, dashboard, player search) use `store.statsIndex(db)` and `store.memo(db, key, build)`, rebuilt after every save or reload (`dataVersion`). Never use them inside a request that changes data before saving.
- `writeDbFile` writes every byte and checks the size before the rename; the ledger head and `finance-pending.json` are written through a temp file.
- A GET that changes something (backup download, Xsolla diagnostic) refuses navigations started by another website (`security.crossSiteNavigation`); backup downloads also need a fresh two-step code when the owner has codes on. Switching codes on logs a high security event.
- After a network wait in a GET, change and save a fresh `loadDb()` copy, never the object read before the wait.
- Staff other than the owner cannot price shop items or tools below half the normal price, give a featured discount above 50% or make VIP last more than twice its length. Staff cannot clear a risk hold on their own winnings; releasing someone else's ticket needs `ticket_takeover`; private matches open for staff with support, disputes, match control or tournaments.
- Cash risk scoring compares every pair of opponents (2v2 too). `economy.sell` refuses players under a payment hold, and Real Money purchases while real money is closed. Free matches never qualify a referral.

Piece 12 account setup: `lib/onboarding.js`.
- `needsSetup` / `setupAllowed` gate unfinished players in `requireUser`. Staff are never gated, and neither are players marked `onboarding.grandfatheredAt`.
- Piece 17: after Discord the only step is **Connect Your Roblox Account** (`/onboarding` shows Connect Now / Later; `/onboarding?connect=1` is the Bloxlink step). There is no platform & region step any more (the Settings match preferences were removed in Round V; country detection and regional rules are unchanged). **Later** is always allowed (`robloxDeferredAt`) and finishes setup. A Roblox account verified before is remembered: `maybeComplete` runs at sign-in, so those players skip the step.
- Bloxlink results are stored on `user.onboarding.roblox`. `/onboarding/roblox/confirm` only links the stored, server-side result for that Discord ID. Settings' Roblox Connect opens `/connections/roblox`, which renders the same page.
- Network calls happen only on GET (POSTs are serialized). Styles live in the `ob-*` classes.

Piece 12:
- Names: once Roblox is linked, `useRobloxName` (`lib/connections.js`, also run by `normalizeDb`) sets the username to the Roblox username (never the Roblox display name). The display name follows it too, unless the player set a custom one (`displayNameChangedAt`). Old names go to `previousUsernames`, so old profile links redirect, and `identity.maskText` rewrites old names in match events (or hides them).
- Rematch / Double (`voteNextMatch` in `lib/v9.js`): open for 2 minutes after a match settles. Every player picks one (`match.nextVotes`); when all picked the same, `buildFollowUpMatch` starts it. Nothing is sent as an offer. Double is 2× this match's entry.
- Admin → Matches (`/admin/matches`, permission `disputes`): `staffDecideMatch` cancels or gives the win, and a reason is required. Finished matches go through `changeMatchDecision` (owner only).
- Past tournaments can be deleted from Admin → Tournaments, the Past tab cards and the tournament's staff tab (`deleteTournamentForm`, permission `delete_content`).
- Deleting giveaways and past tournaments only hides them (`deletedAt`). The ledger is never touched.
- History is kept for 24 hours on players' pages (`HISTORY_KEEP_MS` in `lib/v9html.js`): finished matches (`historyHidden`) and wallet transactions older than that are hidden, never deleted; Match history → Delete old matches (`/history/clear`) hides the finished matches still listed, once every 24 hours (`user.matchHistoryClearedBefore`, `historyClearAgainMs`); and players download everything as CSV (`/history/download.csv`, `/transactions/download.csv`, own data only, with a confirm pop-up). Notifications are deleted for good after 24 hours (`pruneNotifications`, server tick); Discord DMs only go out for the last 30 minutes, so none are lost.
- Tickets wait in Discord queue rooms by `support.ticketGroup` (matchmaking / tournament / system) until claimed. The bot outbox has `queue` and `queueUpdates` lists. A private room (`tickets`) is made only after a claim, with the player and the claimer only. Staff can put a ticket on hold (stops the 30-minute timer) or close it without claiming (a reason is required) on the website or from the card.
- Anti-spam: `ACTION_COOLDOWNS` in `server.js` sets the minimum wait between repeats of each player action. Joining a match and replying to a ticket have no per-player limit. A player can have only one open ticket, and must wait 15 seconds after it closes before opening another (website and bot API). Joining a match and replying to a ticket wait 0.3 s between repeats. Call staff works only while the match is being played (`STAFF_CALL_STATUSES`), once per player (`match.staffCallUsedBy`). A ticket is always a ticket and never becomes a staff call. Match chat: only the players and staff with Support or Disputes can write; spectators only read. The site smoke test switches it off with `PF_TEST_NO_COOLDOWNS=1`, which is ignored when `NODE_ENV=production`. `client-ip-smoke` tests it on.
- Teammate cover (2v2) is chosen when creating or joining a match. `teamPicker` shows the team cards plus Split or Cover (take all) as `teammateEntry`. With Cover, `coverTeammate` records `match.coveredBy[mateId] = captainId`, and only the captain needs both entries. There is no cover button inside the match room. The covered teammate Readies for free. `settle` splits the prize in proportion to what each winner put in, refunds return what each player holds, and `expectedEntry` / `entryPaid` keep decision changes right.
- More staff permissions, off for Admin and Mod until the owner turns them on: `match_control` (Admin → Matches), `ticket_tools` (hold / close without claiming), `ticket_takeover`, `delete_content`, `view_ips` and `view_balances`. Roles → Give someone a role shows the exact player (`/admin/roles/lookup`, `roleLookupCard`) and sends their `userId`. The role is refused if the typed name no longer matches.
- No Roblox, no actions: `server.js` refuses every POST from a player without a linked Roblox account. The exceptions are `ROBLOX_FREE_ACTIONS` in `lib/onboarding.js` (onboarding, Roblox linking, support, notifications, all of `/settings/`, `/profile/customize`, the session heartbeat, logout and /admin) and players still in setup. A form post gets `?popup=roblox_required&popupRef=<page>` ("Connect Roblox Account", Close / Connect), and a JSON request gets 403 with `popup`. `layout()` sets `data-needs-roblox` and `data-roblox-free` (the same list) so `public/app.js` shows the pop-up before submitting (`window.pfShowPopup`). Signed-in players without Roblox see one slim `roblox-banner` under the top bar (not on the Roblox step itself) until Roblox is connected. Connect remembers the page (`?next=` → `user.onboarding.returnTo`, `onboarding.safeReturn`) and goes back there after verifying. Staff are never gated, and nothing is gated while Roblox linking is switched off.
- Hidden opponents have no exceptions: challenges, Rematch / Double and tournament matches are hidden until `startedAt` too.
- Tickets nobody claims close after 30 minutes (`expireUnclaimedTickets`, run by the server tick). The clock restarts on reopen or unclaim (`claimClockAt`). Players can also cancel their own unclaimed ticket (`/support/:id/cancel`). Ticket pages link to `https://discord.com/channels/<guild>/<room>`.
- Rate limits: an internal (private or CGNAT) client address never becomes one budget for the whole site. Signed-in players get their own budget; guests share a pool 50× larger.

Piece 14:
- Profile backgrounds are a Shop type (`background`, `ownedBackgrounds`, `profileCosmetics.background`). There are 10 built-in ones in `lib/shop.js` (`BACKGROUND_CSS`, 1 to 10 Tokens). Nobody gets one free except the owner. The owner uploads more in Admin → Platform → Profile backgrounds (`POST /admin/shop/backgrounds`, owner only, PNG/JPG/WebP checked by magic bytes, 2 MB, 1500 × 500 recommended). Uploads are saved as `DATA_DIR/backgrounds/bgc_<16 hex>.<ext>`, listed in `db.settings.shop.customBackgrounds`, registered by `shop.registerCustomBackgrounds(db)` (run from `normalizeDb`) and served only through `/bg/<that exact name>`. A hidden custom background cannot be bought. Use `shop.backgroundCss(id)` to draw one (`.pf-bg-layer`).
- Staff remove any owned item with the × chips under Admin → Players → Owned items (the same `/admin/users/:id/cosmetics` revoke). The Roles page has Remove role (`role=none`).
- Recent opponents (Matches page): the 5 latest; `POST /recent-opponents/clear` sets `user.recentOpponentsClearedAt` (matches and the ledger stay).
- Bad words: `lib/badwords.js` `badName` (undoes leetspeak, separators and accents; some words count only as whole words, plus an innocent-word list so names like Scunthorpe or therapist pass) blocks display names, team names, staff username changes, Discord sign-in names (falls back to `user_<id>`), Roblox names copied by `useRobloxName` and background names. `maskText` turns bad words into `***` in match chat (the original is kept as `maskedFrom`, never sent to players). Support tickets are not masked, so staff see reported abuse. Tests: `npm run test:badwords`.
- Layout: `.conn-list` rows restack by the width of their own card (container queries), so half-width cards never squeeze text into buttons.

Round V:
- Home: `/` sends signed-in players to `/dashboard` (`dashboardPage`); guests get `guestHomePage`. The sidebar logo opens `/dashboard`, and the sidebar shows a Home button only to players without a linked Roblox account (`onboarding.robloxConnected`).
- Buying Tokens happens only in the Wallet pop-up (`tokenPopup`, `#tokenPop`): "For my wallet" or "As a gift card code" (`kind`). `GET /wallet/buy` and every buy error redirect to `/wallet?buy=1[&package=][&msg=]`, which `public/app.js` opens as the pop-up with the message. The checkout button shows a busy label and, after 15 s without leaving the page, says the payment page did not open.
- CSP `form-action` (`lib/csp.js` `checkoutOrigins`) must include the payment provider's checkout origin: a form POST that redirects to Xsolla or PayDo is blocked by the browser otherwise (that was the "button does nothing" bug, with an unpaid order made on every click). `xsolla.playerMessage` turns Xsolla refusals into a player message (every one says nothing was charged); the details stay on `order.xsollaError`. Browser test: `npm run test:checkout`.
- Required fields show the site's own message (`.pf-field-error`, text from `data-required-msg`) instead of the browser bubble.
- The footer sits at the bottom of the screen at full width on every page (`.main-wrap` is at least the screen height); the top bar and banners never shrink.
- Match preferences (personal max entry) are gone: only the global limit applies.
- Referrals (`lib/referrals.js`): a friend counts after linking Roblox and finishing 3 matches with an entry (free matches never count). Prizes at 5 / 10 / 20 / 30 friends: Recruiter title, border, avatar, then 30 days of VIP, each given once (`user.referralPrizes`). No Tokens are minted; the optional backed Token reward per friend is unchanged. Tests: `npm run test:referrals`.
- Shop purchase preview (`buyPopup` / `buyLook` in `lib/v9html.js`, `#buyPop`): an item's Buy button and Gift button open it with the player's card now and with the item, For me / Gift a friend (VIP), price, Tokens left and a no-refund tick box. It posts to the same `/shop/buy`, `/shop/sticker` or `/shop/gift` routes with its own `requestKey`; purchase logic is unchanged, and without JavaScript the item's own form still buys directly. Browser test: `npm run test:shoppreview`.
- Gift cards store (`storePage` in `lib/giftshophtml.js`): cards in `.gc-main` on the left; balance, country and a categories list (`.gc-catlink`, not `.gc-cat`, which is the card's category label) in a sticky right column `.gc-side`. A search keeps the chosen category (hidden `category` input). On phones the order is title, then balance / country / category chips, then search and cards.
- Automatic country of residence (`countries.autoResidence`, run for every signed-in request in `server.js`): a player who has not chosen a country gets the trusted connection country (`networkCountry`: our Cloudflare edge only; unknown, Tor and XX give nothing), stored as `residency.auto`. It follows the connection until the player picks one; that first pick has no 30-day wait. Restrictions still check the connection country, so nothing is bypassed.
