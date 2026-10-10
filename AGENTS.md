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
- The sidebar logo row (`.sidebar-brand`) is exactly 60px, the top bar's height, so their bottom lines meet; `npm run test:softnav` checks it.
- Support page (`supportPage` in `lib/html.js`, owner's layout 4): the big title and category boxes stay; the link fields with a quick checklist sit beside the message box (`.sp-fields`); a sticky right column `.sp-side` holds Your request (the one open ticket, Open chat / Cancel, recent closed ones; the limit is one open ticket) and Player tips that rotate every 7 seconds (`[data-tips]` in `public/app.js`, arrows and dots, pauses on hover). Every tip must be a real rule; update them when a rule changes.
- Support and Wallet fit one desktop screen (owner: no page scrolling). On Support the footer is hidden, category descriptions are one line, the message box takes the remaining height, and the quick checklist hides below 1600px wide or 820px tall (the rotating tips cover the same points). `npm run test:fit` checks both pages at six desktop sizes, with and without the sandbox banner.

Piece 15 (cosmetics and shop rotation):
- Rarity `mythical` (after Legendary): 5 avatars, titles, borders and backgrounds in `lib/shop.js`. Legendary items get one gentle effect, Mythical several. Avatar art marks moving SVG parts with `fx-*` classes; titles render through `shop.titleHtml(id)` (`.pf-title`, `title-fx-<id>`); Mythical borders are `avatar-border-myth_*` (spinning `::before` ring + `::after` sparks, so those avatars are `overflow:visible`); backgrounds add `shop.backgroundFx(id)` classes (`.bg-fx-<id>` layers). Flashing effects stop under `prefers-reduced-motion`.
- Locker cards show `shop.rarityLabel` (a shop rarity, or Starter / Achievement). The old plain avatars (`LEGACY_AVATARS`: Default, Cyan/Scarlet/Violet Core) are removed from every locker by `normalizeDb`; the player falls back to their starter avatar.
- Shop settings (`/admin/shop`, permission `shop`, on for Admin and Mod by default; added once to saved role permissions by `normalizeDb`): `settings.shop.rotation` read by `shop.rotationSettings`. The shop resets at one instant for everyone (`rotationWindow`, default 00:00 `Asia/Jerusalem`, every N days, DST-safe). Every tab (avatars, titles, borders, backgrounds, stickers; `shop.catalog(type)`) shows exactly `SHOP_SLOTS` = 10 items (5 × 2): "always" items first, then a seeded random pick (`lineup().byType`). Per-item status (always / rotation / off), price override and pinned featured items. `buyItem`, `buySticker`, `giftItem` and paid shop orders refuse items not `onSale`. "Shuffle now" bumps `shuffle`. The Shop & VIP prices form (`shopPricesForm`, `POST /admin/platform/shop`) lives on the same page; its match-rule fields (matches at once, report timers, sticker pace) still need `platform`. Tests that buy a shop item must pick one that is `onSale`.
- Match room: no rank tag; every player votes to cancel (`m.cancelVotes`, 2/2 or 4/4 cancels and refunds); the record-your-game tip is `base.recordTip(kind)` (match, create, tournament). The match room must stay one screen: check the page height after layout changes.

Piece 16 (Wallet pop-up and gift card store):
- The top bar balance, the sidebar Get Tokens and Wallet → Buy Tokens open the Wallet pop-up (`tokenPopup` in `lib/v9html.js`, rendered by `layout()` for signed-in pages from `user._db`): Buy (posts to `/wallet/buy`), Tip (`/wallet/tip`, VIP) and Redeem (`/wallet/redeem`). It is built on every page view, so it uses only cheap lookups (no ledger scans). `/wallet#tokens-buy|tip|redeem` opens it on that tab (`public/app.js`).
- The Wallet page is Real Money (left) and Transactions (right). The Token hero, the pool breakdown and the redeem/tip panels are no longer on it.
- Gift card store: `lib/giftshop.js` (engine), `lib/giftshophtml.js` (pages), `lib/giftshopRoutes.js` (routes). Player pages: `/gift-cards` (Newly added = the 4 newest cards, Most purchased = the 4 sold most, one row of 4 per category with View all, `?category=all`, search by name, brand, description, region or category) and `/gift-cards/mine`. Data is `db.giftShop` (`cards`, `deliveries`); `normalizeDb` adds a starter catalog of 39 cards once, all without codes.
- Only unlocked Tokens pay: backed and cleared (`funded`), through `economy.sell(..., { order: ['funded'] })`. Clearing and legacy Tokens never buy a gift card. `sell` makes one order per `requestKey`, checks payment holds, and gives everything back if no code can be handed out. Revenue goes to `revenue:other`. Owner refunds use Admin → Finance → Sales; the buyer's code is then hidden.
- Staff paste codes (one per line, up to 500 at a time). Codes are stored AES-GCM encrypted (`derivedKey('giftshop-code-enc-v1')`) with an HMAC fingerprint, so a code is never stocked twice on any card ("This gift card has already been submitted."; POSTs run one at a time, so simultaneous copies are caught too). They are handed out oldest first. A card that sold can only be hidden; unsold codes can be removed.
- Places: `'GLOBAL'`, a country code (`'US'`) or a region (`'R:<key>'`). Regions are staff-edited country lists in `db.giftShop.regions` (defaults: SEA, EU, North America, Latin America, MENA, Oceania); one still used by a card or rule cannot be removed. Each card has `where` (where the code redeems). `db.giftShop.rules` = `{ all: { allow, block }, byType: { <category>: { allow, block } } }` limits who may buy (an empty allow list means every country; block wins). Product type = the card's category. Everything is edited with one searchable picker (`[data-place-picker]` in `public/app.js`, a plain comma-separated field without JavaScript).
- A card that is not Global with no rules is restricted: buying it needs a **verified** country (`lib/location.js`) that is compatible (`availableIn`), else "This gift card is not available in your region." All checks run on the server in `giftshop.buy`/`regionBlock`.
- Location (`lib/location.js`): the only trusted signal is Cloudflare's `CF-IPCountry` through the verified edge (`countries.networkCountry`; Tor/unknown = none). `observe` (run in `requireUser`) stores `user.location` (country codes and times only, tied to the linked Roblox account). `check` gives verified only when this request has a trusted country, it has not changed in the last 7 days, and the declared country of residence (Settings, or the selector on the store page) does not differ. A declared country alone never verifies anything. Without `CF_EDGE_SECRET` and Cloudflare in front, every player is Unverified and only open-to-everyone cards sell.
- Card regions must match where the supplier's codes really work. Starter cards only carry a cautious guess from the currency (or none) and are not for sale until staff confirm: saving a card needs the "I checked with the supplier" tick (`confirmRegion=1`, sets `regionConfirmedAt/By`), codes cannot be added and players cannot buy before that (`NOT_CONFIRMED`). `giftshop.confirmRegion` does the same for the preview seed and tests.
- Staff country override (`country_override` permission, off for Admin and Mod until the owner turns it on): Admin → Players → the player → Country. Needs a reason, is audited (`country_override_set` / `country_override_removed`), and is stored as `user.locationOverride` for the linked Roblox account only (`location.setOverride`, `activeOverride`). It verifies that country; nothing else ever does without Cloudflare.
- Admin → Gift card store shows whether country detection works for the current request (CF_EDGE_SECRET set, and Cloudflare's country present). `CF_EDGE_REQUIRED` stays off until Cloudflare and Railway are set up.
- Reveal: bought codes stay hidden until the buyer confirms one pop-up (`POST /gift-cards/mine/:id/reveal`); `revealedAt`/`revealedBy` and an audit entry are kept for good. Only the buyer can reveal. A code whose card does not work in the buyer's verified country is not revealed (support/refund instead). Refunds (Admin → Finance → Sales) work before and after a reveal.
- Admin → Gift card store (`/admin/gift-store`, a quick button in the staff bar). It needs the `gift_store` permission, off for Admin and Mod until the owner switches it on. Pictures are PNG, JPG or WebP up to 2 MB, checked by magic bytes, saved as `DATA_DIR/giftcard-images/gci_<16 hex>.<ext>` and served only through `/gc-img/<that name>`. Without a picture, the card is drawn in its colour with the brand and a large letter.
- Maintenance switch: `giftStore`. Tests: `npm run test:giftshop`, and the gift card store flow in `scripts/site-smoke.js` (which sets `CF_EDGE_SECRET` to send trusted countries). The preview seed stocks a few cards with dummy `PREVIEW-…` codes and gives Vortex dummy backed Tokens. It uses the sandbox's own key file for that and drops the dummy journal seals, like the ledger's. The preview proxy stands in for Cloudflare: every visitor connects from `PREVIEW_COUNTRY` (default `US`; `XX` = unknown).

Finance (design: `privatefrontier-v2/docs/financial/FINANCIAL_SYSTEM.md`):
- **Backed economy (final requirements):** 1 Token = $1 of real backing. `funded_pending`/`funded` are backed Tokens (with `player:<id>:token_backing` in the journal); `promo` is now **legacy, unbacked**: kept, never created again (`appendLedger` refuses positive promo except the return types in `LEGACY_RETURN_TYPES`; tests and the preview use `legacySeed: true`, refused in production), never cash, and **frozen by default** (`finance.legacyUsable(db)` is true only when the owner sets `settings.finance.legacyTokensUsable`). Frozen legacy Tokens can't be spent, staked, tipped or transferred; the owner can still remove them (`includeFrozen` on an `admin_adjustment` debit). `economy.legacyIssues` flags any growth above `legacyBaseline` (recorded once at start-up).
- `lib/economy.js`: `position(db)` (settled vs clearing money, obligations by class, `required = ceil(obligations × 120%) + chargeback reserve`, available business funds, revenue, costs), `fundingProblem`, `reserve`/`release`/`payFromReserve` (`reserved:<purpose>` for grants, staff budgets, tournament and giveaway prizes, staff gift cards, bonuses, referrals), `sell` (one order per `requestKey`, delivery in the same step, `deferred:sale:<id>` → revenue; VIP earned day by day by `recognizeDue`), `refundSale`, `taxFor` (owner rules only), `purchaseFee`, `withdrawalQuote`, `backingIssues`.
- Never mint: grants come from business funds (`financeAdmin.grant`), staff grant only from a budget the owner funded (`fundStaffBudget`, `staffGrant`, route `/admin/users/:id/grant`), tournaments call `fundPrize` before a prize is promised, giveaways and staff gift cards reserve their value when created. Token requests can no longer be approved; staff Token adjustments are gone (the owner can only remove legacy Tokens).
- **Free matches** (`match.free`, `entryPreset=free`): no entry, no prize, no platform fee; no ledger or journal entry is written, and the result counts for rating, ranks, streaks and history. They work with legacy Tokens frozen and real money off (players with 0 Tokens can play). Rematch stays free; Double is refused. `entryPaid` means started or Ready for a free match. Owner switch: Admin → Platform (`settings.freeMatches`, on by default). While paid matches cannot run, the create page offers only Free.
- Token matches are legacy-only (`match_lock` debits `LEGACY_ONLY`, `matchBalance` in v9) and only exist while legacy is unfrozen (`prizeType: 'legacy'`). While legacy is frozen every paid match is a backed cash-prize match (1v1 and 2v2, split or cover, join, Ready, Rematch/Double), all locked through `lockEntry` → `cash.lockStake` (`source` tokens/cash/auto). Country checks use each player's own request (a Rematch/Double vote records `nextVoteChecks`). Tips use `finance.transfer` (class and backing move together), are VIP only, refused on a payment hold, and one per `requestKey` (the tip id is derived from it).
- Spending: `finance.spend` (debit plus backing to an account) or, for products, `economy.sell`. `finance.debit` never goes below zero (`INSUFFICIENT`); owner decision changes record what was already spent in `db.finance.receivables`.
- F2 core is `lib/finance.js`. Every Token ledger entry has a funding class `pool`: `promo` (legacy), `funded_pending` or `funded`. Entries without one are legacy.
- Only `finance.credit` with a `fundingRef` (a verified payment, phase F4) or the return of the player's own locked Tokens (`returnOf`) can add paid Tokens. `appendLedger` refuses anything else.
- Spend with `finance.debit` / `finance.spend`: legacy first, then funded_pending, then funded. It writes one entry per pool, sharing a `groupId`. Match refunds use `refundHeld` (same pools). Prizes use `payPrize` (legacy matches: legacy in, legacy out). Owner decision changes use `reversePayout`, and undoing an adjustment uses `reverseGroup` (refused when the Tokens are gone).
- New entries use seal v2 (`sealV: 2`, which covers every field). Old entries keep seal v1. Never rewrite either.
- `idemKey` on an entry can be used once, and gift card redemptions use one.
- "Accept ledger" (reseal) is refused once paid Tokens or finance journal entries exist (`security.resealAllowed`).
- `integrityCheck` adds `finance.poolIssues`: paid Tokens without a source, and negative paid pools.
- Tests: `npm run test:finance`.
- F3 Admin → Finance (`lib/financeAdmin.js`, `lib/financeRoutes.js`, `lib/financehtml.js`, permission `finance_view`, which is off for staff):
  - Every change is owner only and needs a two-step code. That is `lib/mfa.js`: TOTP with the secret AES-GCM encrypted under `security.derivedKey('mfa-secret-v1')` (the ledger key is unchanged), one use per code, 5 wrong codes per 15 minutes, 8 hashed recovery codes. A code confirms the session (`session.mfaAt`) for `mfaWindowMinutes` (30 by default; an old saved 10 moves to 30 once, `settings.mfaWindow30`).
  - Settings live in `db.settings.finance` (`financeAdmin.settings` merges the defaults).
  - Real money can only be switched on when `launchChecklist` is all true: Token price, reserves, a payment provider with live credentials, a connected payout provider, a cash country, PostgreSQL and owner two-step codes. The manual lawyer-approval, written-provider-approval and identity/sanctions ticks were removed (owner, October 2026); do not add them back as blockers. Today it is not all true (no live provider or payout provider, no PostgreSQL in production).
  - Grants: backed Tokens or Real Money only, from available business funds (set aside at once as `reserved:grant:<id>`). Business money comes from earned revenue or verified owner deposits (`kind: capital` orders, recorded in `db.finance.fundingSources`). Grants at or above `delayThresholdCents` wait `delayHours` in `db.finance.pendingActions` (run by the server tick, cancellable, which releases the money).
  - Staff budgets: caps in `settings.finance.staffBudgets` plus money the owner set aside (`reserved:staff:<id>`).
  - Admin → Finance also has the business/player money position, fees (`purchaseFeeMode`, `providerFees`, `payoutFees`, `surchargeBlockedCountries`), tax rules (`taxRules`, owner-entered only), the legacy switch, sales with refunds, and the settings change history.
- F4 payments (`lib/payments.js`, `lib/journal.js`, `lib/paymentRoutes.js`, `lib/paymenthtml.js`, `lib/terms.js`):
  - Real money moves only through the double-entry, sealed finance journal (`journal.post`). Lines add up to zero per currency, and an `idemKey` can be used once.
  - Orders are created on the server from `settings.finance.packages` (or `kind: product` / `capital`). Packages (`payments.validatePackage`, owner pricing October 2026): at least 5 Tokens, a price is never below the Tokens' $1 value, and the owner sets every price (5 for $5.99, 10 for $12.99, 20 for $23.99, 50 for $56.99, 100 for $110.99; SKUs `tokenblox_5` … `tokenblox_100`); packages that break a rule stay listed for the owner but are not sold (`payments.forSale`). The capture books $1 per Token as backing and the rest as `revenue:token_markup` (`order.backingCents` / `order.markupCents`, `payments.backingCents`), shown to buyers as the package fee (`packageFeeCents`). A bonus is backed from business funds or skipped. Orders carry `surchargeCents`, `taxCents` and `totalCents`; the provider must confirm `totalCents`.
  - Only verified provider webhooks move an order (`POST /api/payments/webhook/:provider`: signature, 5-minute window, unique event id, amount, currency and transaction id must match). The front door treats this path like the bot API: JSON, no origin check.
  - Order states: captured gives **funded at once** when available business funds cover the order with the reserve (`order.instant`, owner decision: no waiting period), otherwise funded_pending; settled plus `clearingDays` (default 0) gives funded (`clearDue`, on the tick). Clearing money never counts as settled cash. Refunds and chargebacks take the order's Tokens back as far as the player still has them. The rest becomes `db.finance.exposures`, plus holds and risk flags.
  - Paid gift cards store `codeHash` and `codeEnc` (no plain code) and are single use; redemption moves the card's backing to the redeemer. Extra value beyond the payment is owner only, with the exact sentence, a reason and a two-step code, and is paid from business funds (`giftcards.addExtraValue`).
  - `testpay` is for tests and sandbox only (never in production, needs `TESTPAY_WEBHOOK_SECRET`), and purchase pages stay closed while real money is off.
  - Every authentic provider event goes through `payments.applyVerified` (one apply per provider event id).
  - **PayDo** (`lib/paydo.js`, built from PayDo's public API docs): off until `PAYDO_PUBLIC_KEY`, `PAYDO_SECRET_KEY` and `PAYDO_API_TOKEN` are set. Invoices are created on `GET /wallet/orders/:id/pay` (never in a POST). PayDo's IPN is unsigned and has no amount, so `POST /api/payments/ipn/paydo` only records a hint (PayDo's published IPs only, `PAYDO_IPN_IPS`); `paydo.sync` (payout tick) confirms each payment through the authenticated transaction API (order id, amount, currency, state), reconciles unpaid invoices, settles after `PAYDO_SETTLE_DAYS` with a fresh check, and sends owner refunds once (`order.refundRequest`, lost answers become `unknown`, never resent). PayDo's documented payout is wallet-to-wallet only and is not connected. Tests: `npm run test:paydo`.
  - **Xsolla** (`lib/xsolla.js`, guide: `privatefrontier-v2/docs/financial/XSOLLA.md`): off until `XSOLLA_PROJECT_ID`, `XSOLLA_API_KEY` (company-wide: refunds, transaction checks and payouts have no project id in the path) and `XSOLLA_WEBHOOK_SECRET` are set; `XSOLLA_MERCHANT_ID` for refunds and payouts; `XSOLLA_SANDBOX=1` (ignored in production). Checkout uses the Catalog API v3 token (`store.xsolla.com/api/v3/project/<id>/admin/payment/token`, Basic `project_id:api_key`) with the package SKU (`package.xsollaSku`, set in Admin → Finance → Token packages, else `<XSOLLA_SKU_PREFIX><package id>`; stored on the order as `xsollaSku`), made on `GET /wallet/orders/:id/pay` after `catalogCheck` confirms the item exists, is enabled and has the same USD price. Every token call carries `user.country.value` or a public IPv4 in `X-User-Ip` (`buyerLocation`: residence `residency.code`, verified edge country, public IPv4, `XSOLLA_DEFAULT_COUNTRY`, sandbox `US`; never private/100.64/IPv6), without which Xsolla answers `0401-2000`. Xsolla's errors are kept on the order (`xsollaError`) and shown on `/admin/finance/xsolla/check` (owner); the returned Xsolla `order_id` is stored (`order.xsollaOrderId`). Webhooks (`/api/payments/webhook/xsolla`, `Signature sha1(raw body + secret)`) accept the combined `order_paid` / `order_canceled` with `billing` and the older separate `payment` / `refund`; `xsolla.normalize` turns both into one event keyed `xsolla:<transaction>:payment|refund`, so mixed formats and retries apply once. Xsolla money stays clearing until `requestSettlement` + `xsolla.sync` verify the payout in Xsolla's paid-payouts report and every transaction (status done) — nothing typed by hand counts as settled. Tests: `npm run test:xsolla` (Xsolla's documented payloads in `scripts/fixtures/xsolla/`), `xsolla` scenario in `test:financepg`.
  - **Token sales** (buying Tokens and paid gift cards) open separately from cash play: `financeAdmin.tokenSalesActive(db)` (sandbox, full real money, or `settings.finance.tokenSalesEnabled` with every `tokenSalesChecklist` item: live provider, recorded provider approval `providerApprovedAt`, 1:1, a country allowing `token_purchase`, Cloudflare edge, PostgreSQL, owner MFA; emergency pause stops it). Routes `/admin/finance/token-sales`, `/admin/finance/provider-approval`. The Buy Tokens page always shows packages, prices and payment methods; closed, it is disabled with the reason. Checkout never opens while sales are off.
- **Xsolla checkout diagnostic** (`/admin/finance/xsolla/diagnose`, owner, GET): six token requests, verdict (works / fixable in TokenBlox / needs Xsolla) and a support message with request IDs; request profile `settings.finance.xsollaRequestProfile` (`xsolla.REQUEST_PROFILES`). Guide: `docs/financial/XSOLLA.md` sections 7–8.
- `payments.applyVerified`: an applied event id is never applied again; a refused one is stored as `<eventId>#refused-<record>` with a content fingerprint, so the same refused event stays refused but never blocks a different, genuine one.
  - Reseller gift cards (for example Kinguin, nothing connected): `giftcards.createResellerBatch` makes inactive codes (status `inventory`, hashed + encrypted, no value owed); the owner exports a CSV and activates sold codes with a sale reference (`activateResellerCards`, backed from business funds). Owner + fresh two-step code: `/admin/gift-cards/reseller`, `/admin/gift-cards/batches/:id/(activate|export.csv)`. Refunded or charged-back paid cards show `refunded`.
- **Sandbox money mode** (`lib/sandbox.js`, `lib/sandboxRoutes.js`): `TOKENBLOX_SANDBOX=1` plus `TESTPAY_WEBHOOK_SECRET`, never in production. It replaces only the launch checklist, country rules and the external identity check; every payment, payout and refund is still a signed test-provider event through the real handlers. Players pay or decline test orders on the order page; the owner's Admin → Finance → Sandbox panel settles, refunds, disputes, charges back and confirms payouts. Every page shows a SANDBOX banner. The preview harness runs in sandbox mode. Payout methods: `cash.setPayoutDestination` (`/wallet/payout-method`; the 72-hour cooldown applies only to a change); no identity check is needed to withdraw (owner decision); `/wallet/verify` stays for the sandbox only. `PAYOUT_TICK_MS` (non-production) speeds the payout job up for tests.
- `npm run test:workflow` (`scripts/workflow-smoke.js`) runs 16 money workflows over HTTP on the real server in sandbox mode (buy → match → win → hold → withdraw → payout, the $5 + $5 owner example, VIP → tip, shop → revenue, gift card → match, staff budget → grant, chargeback, duplicate webhooks, concurrent requests, SIGKILL and restart).
- F5 Real Money (`lib/cash.js`):
  - Real Money is USD in the journal, in the accounts `player:<id>:cash:available|hold|withdrawal`, `match:<id>:escrow` and `payout:in_flight`. Each dollar is in exactly one of them.
  - Cash matches are `match.prizeCurrency = 'USD'`, 1v1 only. They are created through `createMatch(..., {prizeType:'cash'})`; `opts.testCash` is code-only and never comes from a request. Stakes come from Real Money first, then funded Tokens at `tokensPerUsd`, never promo or clearing (`lockStake`). `settleCash` and `refundCash` run once each (idempotency keys).
  - New winnings go to hold for `winnerHoldDays`. Two or more risk signals (`riskScore`: a repeated pair, one-way results, a shared connection, a new account) put the prize under review, which needs `finance_risk` to clear. A shared connection alone never does.
  - The owner's decision-change tool refuses finished cash matches.
  - Withdrawals: `requestWithdrawal` reserves the money at once (one-time `requestKey`), with min/max ($20 minimum floor), velocity, pending-count, new-account and destination-cooldown checks, country blocks, terms and a verified payout method. No KYC (owner decision, October 2026): never add an identity gate. TokenBlox's fee is `withdrawFeeFixedCents` + `withdrawFeePercent` (default $2 + 5%, half-up integer cents: $20 → $3 fee, $17 paid), from `economy.withdrawalQuote`. New withdrawals carry `feeModel: 'platform_v1'`: the fee is `revenue:withdrawal_fees` and the payout provider's real cost is `expense:provider_fees` (never the player's); a payout that costs more than its fee alerts the owner. The Wallet form previews the fee live (`data-withdraw-quote` in `public/app.js`) and sends `quotedPayoutCents`; `/wallet/withdraw` refuses when it differs from the server's quote. Each withdrawal stores its quote; a payout webhook must match provider, `payoutRef`, destination, currency and the payout amount.
  - Withdrawal states: `W_TRANSITIONS`. Review (`finance_withdrawal_review`, two-step code) can approve, hold or reject, but never mark a payout paid. Payouts are marked processing and saved before the network call (`processPayouts`, a 60 s job). A payout with no answer becomes `unknown` and is only settled by `reconcileUnknown*` or a verified `payout.*` webhook, never re-sent.
  - `reserves(db)` is a view of `economy.position` (settled money only). `open()` closes cash features when real money is off, paused, short on reserves, or a critical integrity issue exists; `reserveWatch` (tick) tells the owner when reserves go short.
- F7 countries and terms (`lib/countries.js`, `lib/countryRoutes.js`, `lib/countryhtml.js`, `lib/terms.js`):
  - Countries are all 250 ISO codes. Features are site, registration, token_purchase, giftcard_purchase, giftcard_redeem, cash_match, withdrawal, tournaments and tips. Money features are blocked by default everywhere.
  - The country comes only from `CF-IPCountry` through a verified edge (`security.edgeVerified`) plus `user.residency`. Money features need both, and they must match. Unknown, Tor or `XX` blocks money features (fail closed); the site stays open unless the owner closes it.
  - Use `countries.blockMessage(db, req, user, feature)`. A site block leaves `siteAllowedPath` reachable (wallet, withdrawals, support, legal, sign-in).
  - Admin → Countries: search, ticked or all shown, owner plus two-step code, audited.
  - Money terms: `/terms/money/(payments|cash|withdrawals)`, versioned and hashed. Acceptance is kept in `db.finance.termsAcceptances` and required before purchase, cash stake and withdrawal. Texts are drafts with `[LAWYER]` markers (`terms.lawyerItems()`).
- F6 Admin → Analytics (`lib/analytics.js`, `lib/analyticshtml.js`, `lib/analyticsRoutes.js`, `finance_view`):
  - Shows the overview (payments, Tokens, Real Money, position, checks), six one-series SVG bar charts with tooltips and table views, alerts, per-player finance (the origin of every credit), and the staff and owner audit.
  - Ranges: today, yesterday, 7d, 30d, month, year, all, custom. Times are stored in UTC and shown locally.
  - CSV export (`/admin/analytics/export.csv?type=ledger|journal|audit|players`) is owner only and audited, with formula-injection cells neutralised.
  - Estimated profit is verified money minus everything owed and reserved; customer money is never profit.

Owner decisions (October 2026, see section 18a of the design):
- 1 Token = $1.
- New accounts start at 0 Tokens and $0. There is no starting credit anywhere: `normalizeDb` forces `startingTestBalanceCents = 0`, and a test checks that `ensureDiscordUser` and `seedAdmin` never credit Tokens. The preview seed's balances are dummy data only.
- The settings have floors (`financeAdmin.settings`); the withdrawal minimum cannot go below $20.
- Margins (`economy.marginEstimates`, `actualMargins`, `recordOrderMargin`, `checkPriceProfitability`; Admin → Finance → Margins): margin = what the provider settles − $1 backing per Token − other costs. Estimates use the owner's Xsolla fees (percent, fixed, method, conversion, settlement), tax rules with `collection` (`provider_included` / `provider_added` are Xsolla's and never added by TokenBlox; `tokenblox_added`), `refundLossBps` and `businessTaxBps`; anything not entered is listed as missing, never assumed. Xsolla's reported payout, fees, VAT and country are kept on `order.xsollaDetails` and give the margin at capture; the verified settlement replaces it. A losing price or order alerts the owner once; prices are never changed automatically.
- Optional independent approvers: `settings.finance.secondApproverIds`, `decidePending`.
- Analytics has the Tokens given and Gift cards tabs. Country Restrictions has a change history.
- `scripts/finance-legacy-review.js <db.json>` lists credits that might have been sold off-site (read-only).

PostgreSQL finance storage (`lib/financeStore/`, off unless `FINANCE_DATABASE_URL` is set):
- `saveDb` commits the request's money changes to PostgreSQL first (one SERIALIZABLE transaction, run on a worker thread the main thread waits for), then writes the JSON file. A refusal throws `FINANCE_DB` and drops the request's changes.
- The schema (`schema.js`) is append-only with database checks; never edit a shipped migration, add a new one. Entries keep their exact sealed text in `raw_text`.
- Purchased-Token backing: `payments.syncTokenBacking` (server tick) books spent purchased Tokens as `revenue:token_spend`; paid gift card redemption moves `giftcard:<order>:backing` to the redeemer; chargebacks after spending book `expense:chargeback_losses`.
- Tests: `npm run test:financepg` (skips without PostgreSQL binaries; `FINANCE_PG_REQUIRED=1` makes that fail). Migration v2 adds checks for `reserved:`, `deferred:`, `tax:` and `giftcard:` accounts and one sale per request key.
- Timeouts: the worker runs one operation at a time. A commit whose answer is lost is never guessed: `send()` ends the worker, `outcome` ends the old PostgreSQL backend and checks the commit's receipt (`fin_commits`, migration v3, written in the same transaction). Committed → the save goes ahead; not committed → `FINANCE_DB` (`pg: 'TIMEOUT'`); unknown → money pauses and `data/finance-pending.json` keeps the question until `retry` (payout tick, every minute) or the next start answers it (a late commit is restored from the database and logged as `finance_late_commit`). Waits: 15 s per commit, 8 s per read (`FINANCE_DB_TIMEOUT_MS` outside production).
- The owner's 40 economy scenarios: `npm run test:economy` (`scripts/economy-smoke.js`). Tests fund the business with `scripts/helpers/fund.js`.

App store, Release B2-0 (`lib/appStore/`, **built but not used by the site**; plan: `privatefrontier-v2/docs/performance/RELEASE_B2_PLAN.md`):
- `db.json` is still the only store. Do not load `lib/appStore` from `server.js` or switch storage without the owner's approval of B2-1.
- `layout.js` / `rows.js` map non-money data to the `app` schema (exact JSON text per row, list order kept); money keys (`ledger`, `finance`, `giftCards`, `settings.finance`, `settings.countries`) are never stored there. `schema.js` migrations are append-only. `pg.js` commits one change set per transaction with a receipt in `app.commits`.
- `tracker.js`: proxies mark changed records; `snapshot` / `verify` is the shadow verifier. `PF_APPSTORE_SHADOW=1` (ignored in production) checks every save of a test server; `npm run test:appstore:shadow` runs the site and workflow smoke tests that way and fails on any missed change or unexpected shared object. Do not store one live object in two records (copy it, as `audit()` does).
- Tools (staging only, synthetic data): `scripts/appstore-import.js --staging`, `appstore-export.js`, `appstore-verify.js [--invariants]`, using `APPSTORE_DATABASE_URL`. Tests: `npm run test:appstore`, `npm run test:appstorepg` (throwaway PostgreSQL; skips without PostgreSQL binaries unless `APPSTORE_PG_REQUIRED=1` or `FINANCE_PG_REQUIRED=1`).

Piece 17 (guest access, sessions, match room):
- **Guests:** `layout({ guest: true })` gives signed-out visitors the guest shell (Home, Tournaments, Leaderboard; Matches and History are shown locked). `requireUser` never forces a sign-in: a guest gets `guestBlocked` (back to the public page they were on, or `/`, with `?popup=login_required&popupRef=<wanted page>`; JSON gets 401). Public pages use `viewerOrGuest`, and their views must accept `user = null`. Login (`/auth/discord?next=`) keeps the wanted page in the `pf_oauth_next` cookie (`returnPath`: same-site paths only) and the callback returns there (or to onboarding first).
- **No Home page for signed-in players** (owner decision): `/` and `/dashboard` go to `/matches` (keeping `?msg`/`?popup`), sign-in lands on Matches or the wanted page, the logo links to Matches, and the getting-started guide shows on Matches.
- **Layout fixes (October 2026):** the match room keeps the left sidebar (the old top-bar quick links are gone). Scrollbars share one thin style (end of `styles.css`). The sidebar's Get Tokens is a real button. A bordered avatar in the top-right pill is scaled down (`transform:scale(.72)`) so every ring fits inside the pill. The Wallet fits one desktop screen: six totals in `.cash-grid`, and only the transactions list scrolls. Customize profile scrolls only its item grid, and `shop.sortLocker` lists every locker from the lowest rarity to the highest (nothing equipped, Starter, Common … Mythical, then Achievement items).
- **In-place navigation loading bar** (`.pf-progress`, `public/app.js`): it only appears when a page takes longer than `BAR_DELAY` (450 ms), and it fades out where it is. It used to show after 90 ms and jump to full width, which flashed a blue line on most switches. `npm run test:softnav` fails if the bar shows on a normal switch.
- **Sessions** (`lib/auth.js`, owner decision): players stay signed in and are never signed out for inactivity (closing the tab or browser, refreshing, a lost connection, days or weeks away). Any visit renews the session (`renewSession`, at most once a day: `expiresAt` = now + `PLAYER_SESSION_MS`, 400 days) and its cookie (`renewSessionCookie` in `server.js`, same Max-Age, HttpOnly, SameSite=Lax, Secure on HTTPS); 400 days is the longest browsers keep a cookie, so only a player who never opens TokenBlox for that long is signed out. A player's session ends only on logout, "sign out other sessions", a ban or suspension (they delete the player's sessions), or staff revocation. Do not add an inactivity or time limit for players without the owner's approval. Staff, Moderators and the Owner (owner decision, October 2026): signed out after 3 days without recorded activity (`PRESENCE_GRACE_MS`, counted from the last page load, action, heartbeat `POST /session/presence` or live match-room poll; `auth.countsAsPresence` decides, JSON polls and prefetches never count), 7-day cap even when active (`STAFF_MAX_MS`), never renewed, and every sign-in shows Discord's authorization screen. `markPresent` records `presentAt` (staff presence, dispute case owners). Matches and money are never touched by a session ending.
- **Social links:** owner-only in Admin → Platform (`lib/social.js`, https only); icons show next to Login and the profile controls only when a link is saved.
- **Match room:** on desktop the big sidebar is hidden (compact top bar with logo and quick links), the page itself never scrolls (`html:has(.mr-fit)`), and the main column, chat feed and rules dock scroll inside their own panels with `overscroll-behavior: contain`. One info row has Mode, Region, Platform, First to, Entry, Prize and Invite.
- **Tournament rows in match history** (`tournamentRowResult` in `lib/v9html.js`): display only. A defeat shows a red `-0.00`, a victory a green `+` with the tournament prize the player really received (`tournament_prize` ledger entries, shown on their last match of that tournament), otherwise `+0.00`. Balances and the ledger are untouched.
- Tests: the session rules in `npm run test:security`; guests, Login Required, Connect Now / Later, the banner, return paths, social links and tournament rows in `scripts/site-smoke.js`; OAuth `next` in `npm run test:clientip`.

Piece 18 Match Results & Dispute Management (`lib/disputes.js` rules, `lib/disputeshtml.js` pages, tests `npm run test:disputes`):
- Roles keep their stored keys (`admin`, `mod`, `owner`) but are shown as **Staff** (teal), **Moderator** (navy) and **Admin** (orange/gold); match chat uses the short badges STAFF / MOD / ADMIN (`roles.CHAT_BADGES`, `base.roleTag(user, small, true)`).
- Results: each team's host (captain) presses **Victory** (pop-up: By Score / By Time) or **Defeat** (confirm pop-up). Both unlock 2 minutes after the start for everyone (no VIP head start). By Time is accepted only 7 minutes after the start (`disputes.JOIN_MS`). Reports store `result` and `method`; old forms that post `winnerId` still work. Players cannot change a result.
- After the first report the other host has 5 minutes, 3 when anyone in the match has VIP (`disputes.resultWaitMs`); then that report counts (`applyDeadlines`, `settledBy: 'no-response'`), unless staff were called (then a `staff_call` case). Victory + Defeat settles at once. Both Victory → `disputed`, a `dispute` case and a 5-minute proof time (`PROOF_MS`); when it ends staff review the match. **Nothing awards a match automatically.** Both Defeat → `staff_review` and a `both_defeat` case.
- One case per match (`match.case`, reused, never duplicated). `disputes.tick` (run by `applyDeadlines`) does the following:
  - opens a `no_result` case 25 minutes after the start when nobody has reported (the match keeps going and a later result still counts);
  - marks a case nobody claimed for 5 minutes as IMPORTANT — MUST REVIEW (`claimDeadlineAt`);
  - releases an owner who has been gone 10 minutes or lost the permission;
  - ends proof time and rematch votes;
  - gives older `disputed` / `staff_review` matches a case.

  All timers are timestamps on the match. `settle` and `refund` call `disputes.reconcile`, so a decided match closes its case once.
- Ownership: one decision owner (`claim`). Moderators/Admins `join` as helpers, or `takeOver` when they rank higher (the old owner stays a participant). `release` gives the case back. `ensureDecider` runs before every staff decision. Staff never handle a match they play in, or one with a player of their rank or higher. Permission: `disputes` (Match decisions).
- Admin → Match Disputes is `/admin/disputes`. Its actions are `/admin/disputes/:matchId/(claim|release|join|takeover|request-mod|quick|rematch|resolve|penalty)`; proof timer actions still go through `/admin/matches/:id/v9-action` (`staffMatchAction`). The tools:
  - Quick messages (`disputes.QUICK`). Moderator Investigation Required also sets `mod_required` and alerts the Moderators.
  - Require rematch: the two hosts get a 5-minute Continue/Refuse vote at `/matches/:id/rematch-vote`. Both Continue restarts the same match with no new entry. Continue + Refuse means the Continue side wins By Time. Both Refuse, or no vote, goes back to staff; silence never counts as Refuse.
  - Resolve (a reason is required).
  - False-claim penalties through `moderation.setStanding`: a warning needs `chat_restrict`, a 24-hour restriction needs `suspend_ban`.

  Every step goes into `case.log`. Changing a finished decision stays owner only (`changeMatchDecision`), and the case logs it as an override.
- Evidence goes in the match chat:
  - Links (Streamable and others).
  - Uploads from the chat's attach button: PNG/JPG/WebP/GIF up to 5 MB, and MP4/WebM up to `supportUploadMaxBytes`. Files are checked by magic bytes and stored in `DATA_DIR/uploads` (gitignored). Only the match's players and staff can open them, at `/match-files/:matchId/:fileId`.

  `disputes.recordEvidence` saves each item on the case. Evidence never decides a match by itself.
- VIP: the "Quicker Submission Time" perk and the auto-win / VIP report-delay Shop settings are gone. The perk "Faster Result Deadline" (3 minutes when anyone in the match has VIP) replaces "Faster Unanswered Wins". The 10-minute result window (`resultSubmissionDeadlineAt`) is no longer set or used.

Staff link controls: `user.connectionBlocks[roblox|twitch|x|all] = {until|null, reason, byUserId, at}`. Use `linked.activeBlock` / `blockMessage` / `staffDisconnect` from `lib/connections.js`. Routes are `/admin/users/:id/connections/(disconnect|block|unblock)` (permission `connections`).

Piece 10 modules: `lib/roles.js` (roles stored as admin < mod < owner, shown as Staff < Moderator < Admin, permission keys, `can`, `canActOn`,
`staffWith`; staff routes use `requirePermission(req,res,db,key)`, and `user.isAdmin` still
means "any staff"), `lib/staffhtml.js` (Roles page, Owner window, staff search),
`lib/identity.js` (hidden opponents until both are ready), `lib/score.js` (first to N and
"3+2" win by 2), `lib/stickers.js`, `lib/giveaways.js`, `lib/settingsIndex.js` (footer settings
search). Owner decision changes are `reverseStaffAction` / `changeMatchDecision` in `lib/v9.js`.
Shop and VIP prices live in `db.settings.shop` (read with `shop.shopSettings(db)`). Pop-ups after
a redirect use `?popup=<key>` with the keys listed in `public/app.js`. Preview personas: Vortex
(player), Jinx (rival), PF_Admin (owner), Sentinel (mod), Warden (admin).

Piece 9 modules: `lib/tournamenthtml.js` (tournament page tabs, bracket drawing, the shared
create/edit settings form) and `lib/tournamentSettings.js` (one parser for create, edit and
templates). Single elimination and Groups → Bracket playoffs use a fixed bracket tree
(`makeTreeStage` in `lib/tournaments.js`); prizes are `prizeCents` plus `prizeSplit` place ranges.

Piece 8 modules: `lib/legal.js` (Terms/Privacy), `lib/rules.js` (general + per-game match
rules, editable in Admin â†’ Platform â†’ Games), `lib/playercard.js` (card/compare stats and
player search ranking), `lib/shop.js` (catalog, blocky avatar SVGs, featured row, VIP, tips).
`public/app.js` is the one shared browser script (player card, compare, tips, generic
`[data-tabset]` tabs, the styled drop-down used for every `select` (add `data-native` to opt out), pop-ups, the settings search and the tournament settings
form), served at `/app.js?v=N` â€” bump N in `layout()` when you change it. The site name is TokenBlox in all
visible text; env names (`PRIVATEFRONTIER_URL`), folders and the `pf_session` cookie keep
their old names on purpose.
- Rules (owner, October 2026): 9 general + 8 game rules in `lib/rules.js`; the Rules page and match rooms say "Game rules" (the game name only appears when more than one game is on, also under ROBLOX on the home card). `upgradeStoredRules` (run by `normalizeDb`) moves a stored list that is exactly an older shipped default to the current defaults; a list staff edited is never touched. Rule 1 matches the system: joining is 7 minutes, then Call staff / the no-show claim and a staff decision, never an automatic forfeit.
- Home (owner pick F1, October 2026): stat tiles (`home-stat-tiles`), How it works steps and feature cards (`homeHowItWorks` in `lib/html.js`, `hw-*` classes). Guests get the same Home at `/` (`dashboardPage(db, null)`, account-only links carry `data-login-required`). Every card opens `/how-it-works#<section>`, the fourth Legal tab (`legal.howItWorksPage`); it is linked from the Legal tabs and the Home cards only, never the menu, sidebar, footer or settings search. Step 1 links to Roblox verification (`/connections/roblox`). Soft navigation keeps a link's `#section` and marks it `.is-target`.
- Join Server (match room, October 2026): `joinServerBox` in `lib/v9html.js`, shown only to the match's own players from the ready check until the match ends (`showJoin`). It re-checks the saved `hostServerUrl` with the same rule as posting one and opens it as a plain new-tab link, so the browser and the operating system decide whether the Roblox app opens. No link or an invalid one shows the red disabled state (`.mr-join.is-missing`). Copy link (`data-server-copy` in `public/app.js`) tries the clipboard, then the copy command, then shows the link selected. Staff who are not playing keep the link in the Host server tab. Regular-match host links go through `robloxGames.regularServerLink` (owner: any server of a game): a share link of type Server or ExperienceDetails, `/games/<place>` with or without `privateServerLinkCode`, rebuilt from the checked parts; profiles, catalog, groups and ro.blox.com are refused. `robloxGames.appLink` builds the documented direct-to-app link `roblox://placeId=<id>[&linkCode=<code>]` (only for `/games/` links), shown as Open in the Roblox app.
- Missing host link: tournament matches alert staff 7 minutes after the host is picked (`tournaments.hostLinkWatch`); regular matches alert support staff once, 7 minutes after the start without a link (`v9.regularHostLinkWatch`, server tick). Neither changes the host, status or timers.
- Ready timer (regular matches, owner decision October 2026): 4 minutes (`readyTimeoutSeconds` 240; a stored 600, the old default, moves to 240 in `normalizeDb`). When the joining side has not pressed Ready, `removeUnreadyJoiners` (from `applyDeadlines`) returns their locked entries, records `match.readyKicks` (counted as no-shows in `progression.reliability`) and reopens the match (`status: 'waiting'`, new `openExpiresAt`). Challenges, Rematch / Double, cash-prize matches and a match whose host side is the one not ready are cancelled and refunded as before. The host can always Cancel before start. Opponents stay hidden until the match starts. Tournament matches keep their own flow.

Discord / tournament / owner-finance project (started October 2026):
- Design: `privatefrontier-v2/docs/discord/DESIGN.md`. Progress and open owner questions: `privatefrontier-v2/docs/discord/PROGRESS.md`. Read both before continuing; update PROGRESS.md after every phase.
- Nothing from this project is merged, deployed, posted to the live Discord server or applied to live balances without the owner's explicit approval. Discord posting ships switched off.
- Discord → website authority: a Discord role (Staff WS / Mod WS from `/setup set`, Manage Server, Administrator) never grants website permissions. Every bot API route that changes website data on behalf of a Discord user decides on the website: `botStaff(db, discordId, 'support')` in `server.js` (the linked TokenBlox account and its staff permissions) for claim, staff resolve, reopen by status, emergency misuse warning and reopen decisions; the ticket owner (`request.discordUserId`) for their own resolve, the 30-second escalation and reopen requests; ticket messages are labelled staff only for website staff with Support (anyone else in the room is stored as "(not TokenBlox staff)" and nobody is told staff replied). Hold / close without claim keep `ticket_tools`, takeovers `ticket_takeover`.
- TokenBlox Bot state (`privatefrontier-bot/src/storage.js`, `data/state.json`): the `/setup set` fields (`SETUP_FIELDS`: support/logs/announcements channels, `staffRoleId`, `higherUpsRoleId`) are always taken from the file on save, so a handler saving an older copy can never undo or reset them; only `/setup set` (`saveState(state, { setupGuildId })`) changes them. A damaged file is copied aside (`state.json.damaged-<time>`) and never overwritten. Tests: `privatefrontier-bot/test/storage-smoke.js` (run by `test:discord-e2e`). The file only survives redeploys if the bot's Railway service keeps `privatefrontier-bot/data` on a volume.
- Discord sync is `lib/discord.js`: owner setting `db.settings.discord.mode` off / test (private test channel) / live; each announced item keeps `item.discord = {channelId, messageId, hash, lease, …}`. The outbox (also sent inside `GET /api/bot/support/outbox` as `discord`) hands out posts under a 60 s lease and edits when the rendered hash changes (10 s debounce; status changes at once). Only the lease holder can link a post (409 = duplicate, the bot deletes it); a retried post (`recover`) first looks for the bot's own message. Buttons use `tbx:<area>:<action>:<id>` and are answered by `POST /api/bot/discord/interact` (Discord user ID only, guild checked against `DISCORD_GUILD_ID`). The bot side is `privatefrontier-bot/src/sync/` and draws whatever JSON the website returns. Test knobs (never in production): `PF_TEST_DISCORD_EDIT_GAP_MS`, `PF_TEST_DISCORD_LEASE_MS`.
- Giveaway prize types (`lib/giveaways.js`): `tokens` (staff + budget, unchanged), `bonus` (owner, needs `lib/promo.js`), `cash` (owner, only while real money is on, `reserved:giveaway:<id>` → winner cash hold), `giftcard` (owner, reserves real store codes: `code.reservedFor`; `giftshop.isFree` is the one stock rule). Cash and gift card giveaways check the player's location (owner decision 3, final): on the website from the request; from Discord from `location.checkStored` (the country verified on the player's own visits in the last 24 hours, same Roblox account, unchanged for 7 days, matching residence, or a staff override; never the bot's address). If that is missing, Discord answers privately with Complete Entry on TokenBlox. Both paths call `giveaways.enter`, so there is one entry list and no duplicates. Winner notices use type `giveaway_won`, which is never sent as a DM. At the draw (owner answer, October 2026) `drawProblem` checks every entrant again (VIP for VIP giveaways, a linked Roblox account while Roblox linking is on, standing, staff) and leaves the ineligible out before the shuffle (`g.drawExcluded`, each told why); `drawRuleText` states this on the website card, the Discord announcement and the Discord entry answer.
- Tournaments in Discord (`lib/discordTournaments.js`): announcement + private answers; alerts are `db.discordAlerts` records (keys `match:` / `link:` / `warn<min>:` / `ntf:`) created by `scanAlerts` on the tick and re-checked by `stillValid` before delivery; each alert @mentions the player in their private thread (`user.discordAlerts`: requested → active, thread made by the bot as a private, non-invitable thread in the tournament or test channel) and is deleted after 15 minutes. Tournament notices are never DMs (`dmWorthy`). Test → Live: when the mode is Live, an active thread whose `parentId` is not the live tournament channel moves by itself (`discordAlerts.moving`, new thread requested with `moved: true`, the player's original opt-in point kept so nothing is sent twice, held alerts wait instead of being dropped, refusals retried with backoff up to 8 times); the old thread goes to `user.discordAlertsRetired` and is deleted through the leased thread deletes. Test knobs: `PF_TEST_DISCORD_ALERT_TTL_MS`, `PF_TEST_DISCORD_MOVE_RETRY_MS` (`PF_TEST_DISCORD_LEASE_MS` also shortens thread leases).
- Tournament matches get a random host (`match.hostUserId`, `hostSide`, set once in `createTournamentMatch`); only the host may post the server link. Host links are checked by `lib/robloxGames.js` (owner decision, October 2026): each game's `robloxUniverseId` + `robloxPlaceIds` (Admin → Platform → Games) are confirmed by Roblox's public place → universe lookup from the payout tick (`robloxGames.sync`, never in a POST; `game.robloxCheck`, keyed to the identity so any change needs a new check); only `roblox.com/games/<confirmed place>…?privateServerLinkCode=` links are accepted and stored rebuilt from place + code; share links are refused (Roblox resolves them only for a signed-in account). `identity.liveControls` gives the link only to the match's players and staff (`canSeeServerLink`). Tests: `npm run test:roblox-links`. An unanswered no-show claim in a tournament match goes to staff (`no_show` case), never an automatic win. A ready-check no-show is replaced where fair (`replaceMissingSide`: SE round-1 reserve list, DE/Swiss bye holder, ladder re-queue) or waits for staff with no time limit (`node.status = 'staff_review'`, `reviewOpenedAt`, `reviewForfeitWinnerId`; owner decision, final): nothing is decided automatically, and staff decide with Record result (`forceBracketWinner`) or Disqualify on the tournament page. Reserves live in `tournament.reserves`, never in `entrants` until promoted.
- Bonus Tokens (`lib/promo.js`):
  - Promotional Tokens with their own sealed ledger, `db.promoLedger` (kept in the JSON data, not in PostgreSQL; the PostgreSQL plan awaiting approval is `privatefrontier-v2/docs/discord/BONUS_LEDGER_POSTGRES_PLAN.md`). They are never added to Tokens, pools, the journal, revenue or Real Money, and never withdrawn, transferred or mixed.
  - Owner rules live in `settings.finance.promotional`: the spending switch (off by default), the categories (cosmetics / stickers / tools) and the monthly cap (paid in the last 30 days plus open promises).
  - Each player has a switch, `user.promoSpending.mode`.
  - Spending goes only through `economy.sell(..., { payWith: 'bonus' })`, and `promo.categoryOf(sku)` decides what is allowed. VIP, gifts and gift cards are never allowed.
  - Bonus prizes: owner-only giveaways (`prizeType: 'bonus'`) and tournaments (`prizeType: 'bonus'`) pay with `promo.credit` and an `idemKey`.
  - The old frozen legacy "promo" pool is a different thing.
- Adjustments (`lib/adjustments.js`):
  - Owner only, with a fresh two-step code, a listed reason, the typed confirmation sentence and a one-time `requestKey`.
  - Bonus Tokens can be credited or debited.
  - Backed Tokens: a credit is an owner grant; a debit takes what is left and records the rest in `finance.receivables` (never a negative balance).
  - Real Money: a credit is a cash grant; a debit is locked.
  - `reverse` writes the opposite adjustment. It checks everything first (a refused reversal changes nothing); the writes of `create` and `reverse` run in `atomically()`, which puts everything back if one throws half way. One reversal per adjustment; a resent `requestKey` gets the first answer.
  - Backed and Real-Money credits are grants. Only `executeGrant` tells the player "received"; before that the player is told pending / waiting for approval / approved / cancelled (`tellRecipient` in `lib/financeAdmin.js`), and `adjustments.grantChanged` keeps the adjustment's status in step.
  - The player sees `/wallet/adjustments/:id` and appeals with a support ticket for 30 days.
  - Owner pages: Admin → Finance → Players (`lib/playerFinancehtml.js`). Tests: `npm run test:promo`.
- Two-step codes are not only for Finance:
  - Any staff member uses `/admin/finance/mfa/*` and the page `/admin/finance/two-step`.
  - A fresh code is required for:
    - the staff budget grant;
    - the owner's legacy Token removal;
    - decision changes listed in `MONEY_REVERSALS` (`lib/v9.js`);
    - changes to finished matches in Admin → Matches (`freshCodeProblem`).
