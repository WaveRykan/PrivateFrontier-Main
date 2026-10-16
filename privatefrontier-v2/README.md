# TokenBlox

TokenBlox (formerly PrivateFrontier) is a Discord-gated competitive match and tournament platform for Roblox games, starting with Frontier. Players must be 18 or older. The code folders keep their old `privatefrontier-*` names so deployments do not break.

## V9 systems

- Discord OAuth sign-in for members of the TokenBlox Discord server (the verified role can be required again in Admin → Platform → Sign-in & matches) and first-login PC/Mobile/Both + EU/NA/ME onboarding.
- Separate TokenBlox username (staff-only changes), display name (once every 7 days; VIP any time) and Discord username (synced from Discord automatically).
- Private player markers and notes that only the marker owner can see; no player-blocking feature.
- Recent opponents, sessions/devices, security alerts, notifications and unread indicators.
- Token ledger with unique transaction IDs, available/locked balances, refunds, prizes, referral rewards, admin adjustments, future Roblox unlink fees, and an original TokenBlox Token mark in the UI.
- 10% platform fee fixed in V9. Example: two 0.5 Token entries -> 1.00 pool -> 0.10 fee -> 0.90 winner payout.
- Entry presets 0.5 / 1 / 2 / 5 / 10, custom amount, All In confirmation, and owner-configurable min/max limits.
- Public/private-code matches, code expiry/regeneration, Quick Match based on each captain's last settled round, two saved/favorite presets, remembered filters, rematches, and spectator privacy.
- PC / Mobile / Both preference, with optional strict platform lock.
- Ready check, server-backed timers, pre-start cancellation/refund, live player chat, permanent activity timeline, and two-sided cancel voting.
- Result reporting unlocks after 2 minutes. Conflicting reports start a 3-minute Streamable evidence round.
- One proof vs no proof can settle on timeout; both or neither go to staff review. Staff can pause, extend evidence by 1–3 minutes, request another evidence round, award a side, or no-contest/refund with a required reason.
- Support controls both outside and inside live chat, required staff resolution category/reason, immutable resolution transcript snapshots plus live transcripts, feedback, duplicate/cooldown protection, reopen/emergency flows, and website<->Discord sync.
- Safe website support attachments: PNG/JPEG/WEBP/GIF/PDF/plain text, maximum 5 files and about 15 MB total, signature validation, private authenticated retrieval for TokenBlox Bot.
- Teams with Owner / Captain / Member roles, expiring invites, activity log, and ownership transfer.
- Connections: Discord is required; Roblox and Twitch link through their official sign-in (see Piece 7). Unlinking Roblox costs the Shop's Unlink Game Account price (2 Tokens by default) and waits 24 hours before a new Roblox account can be linked.
- Referrals with qualification rules and configurable rewards; account creation by itself does not qualify.
- Streamer Mode, privacy preview, notification preferences, global search, announcements, audit log, staff notes, account standing, and feature-specific maintenance controls.

## Piece 6 additions

- Gift cards: admins create single-use or shared codes (Admin → Gift cards); players redeem them in Wallet. Every redemption is a ledger entry.
- Tournaments can have a start date and time: check-in opens and the event starts automatically, or waits for staff if too few players are ready. Players can leave before the start.
- Admin overview refreshes itself and lists everything that needs staff. Players page with search, filters, timed restrictions/suspensions and per-player history. Support queue with ticket stages, overdue highlighting and Discord sync health.
- Feature-specific maintenance switches for matches, tournaments, teams, support, Token requests, gift cards and profile edits.
- Notifications center with tabs and a bell drop-down, one styled confirmation dialog, consistent empty/error states, and a phone menu that matches the sidebar.
- Rubik is self-hosted; Matchmaking is retired in favour of Quick Match and the open match list.

## Piece 7 additions

- Reliability: every request works on one shared copy of the data, so a slow request can no longer erase a Token change made meanwhile. Basic rate limits and security headers on every response.
- Open public matches expire after 20 minutes (Admin → Platform; was 60) and refund the creator. Two accounts on the same internet connection cannot play each other unless staff allow it per player.
- New match room (steps, team cards, "What to do now"), step-by-step Create match with custom entry, Your matches shows the last 5, and a monthly Match history page.
- New Token coin (now marked TB), sharper and easier-to-read design across the site.
- Connect and disconnect Roblox/Twitch/X from Profile or Settings → Connections (needs the keys below). Admin can require a linked Roblox account to play.
- Skill rating with ranks (Bronze → Champion after 5 placement matches), reliability score, achievements that unlock profile items, monthly leaderboard (default) and a Rating leaderboard.
- Challenge a player from their profile: a private match only they can join or decline.
- Several games: Admin → Platform → Games. Players only see a game picker when more than one game is switched on.
- TokenBlox Bot sends important notifications (match joined, challenges, support replies, tournament start) as Discord DMs; players can turn this off in Settings.

## Piece 8 additions (TokenBlox)

- Renamed to TokenBlox everywhere players see it. Footer on every page with Terms of Service (/terms), Privacy Policy (/privacy) and Rules (/rules), all readable signed out. Terms: law of England and Wales, 18+, contact tokenbloxcontact@gmail.com. Have a lawyer review them before any real money.
- Home page fix: the "No live tournaments" box used to cover the whole page when there were no tournaments.
- Names: display name once every 7 days, TokenBlox username changed only by staff (Admin → Players; old names are reserved and old links redirect), Discord username synced by the bot.
- Every on/off setting is a round On/Off switch.
- Match room: match on the left, chat on the right. Details strip, 4-step progress, team cards with "Playing as" (verified Roblox username + copy), Victory/Defeat, host server link (the creator always hosts), game + General rules tabs (editable in Admin → Platform → Games), and "Call staff" so match problems are solved in the match chat. Unfinished matches show as 1v1/2v2 shortcuts in the sidebar.
- Create match fits on one screen; Ruleset removed everywhere.
- Click any username for a player card pop-up with stats, Discord ID copy, Roblox profile link, Compare and Tip. Search finds players by username, display name, Discord username/ID or Roblox username.
- Shop: 10 avatars (blocky artwork), 10 titles, 10 borders in Common → Legendary rarities, 0.5–5 Tokens, a daily featured row at 20% off, and the Tokens tab (requests + gift card codes).
- VIP: 3 Tokens for 30 days, no auto-renew, gold username, VIP badge, and tips. Tips: VIP only, up to 50 Tokens a day, never between accounts on the same connection, accounts must be 7 days old. Staff can give/remove VIP and restrict match chat from Admin → Players.

## Piece 9 additions

- Match room fits one screen on desktop (no page scroll from 1280×720 up): one header row, detail tiles, progress, What to do now, both teams side by side and one tabbed panel for Host server / Rules / Staff tools; the chat stays on the right at the same height. Phones keep the stacked layout.
- Call staff lists the reasons as cards. Drop-downs marked `data-pf-select` use the site's own styled list. The Token coins on the Create match Entry buttons are round again.
- Sidebar: Home, Notifications and Settings moved to the top bar (logo, bell, gear next to Sign out); every item has an icon and each category has its own colour. The bell drop-down has a gear that opens the notifications inbox.
- Tournaments page: compact hero with the "No live tournaments right now" box when nothing is live; the whole card opens the tournament.
- Tournament page tabs: Overview (registration progress, format explanation, settings, top prizes, rules, participants 4 per row), Prizes, Groups & Bracket (group tables and a drawn bracket with search) and a Staff tab for admins with an Edit settings form.
- Brackets follow a fixed tree with standard seeding and byes for the top seeds, so odd player counts never leave anyone waiting; disqualified winners give walkovers and every bracket runs to its Final. Group winners are seeded first and group-mates are kept apart in the playoffs; group ties are broken head-to-head.
- Prizes: a pool split by place ranges (1st, 2nd, 3rd-4th, 5th-8th ...) with quick presets. Shared finishes split the prizes of the places they share; unreached places are not paid; disqualified players get nothing.
- Admin tournament settings: game mode, specification, description, extra rules, first to for groups / bracket / final (labels like 3+2), ready check time, no-show forfeit, prize pool and split. Templates keep the whole form.
- Customize profile: everyone starts with the Newbie title and no borders (more from the Shop, achievements or staff), plus a Randomize button. The legal pages no longer show a "Last updated" line.

## Piece 10 additions

- Staff roles, lowest to highest: Admin < Mod < Owner. The owner has every permission and decides what Admins and Mods may do (Admin → Roles), per role or per person, including who can give money. Staff only act on players ranked below them. Role tags shine on profiles, the player card and match chat (Owner white, Mod navy blue, Admin orange). The Owner window (Admin → Owner window) lists everything everyone does and can undo staff decisions or change a match result; payouts, refunds and rating changes are reversed through the ledger. Staff search covers players, matches (ID or private code), tickets, tournaments and gift cards. Important staff actions use red buttons with a confirm pop-up.
- Hidden opponents: in normal matches the other side shows as "Opponent" until both sides are ready (match room, live updates, chat, lists, notifications, bot API). Staff always see names; challenges, rematches and tournaments are never hidden. Switch: Admin → Platform → Sign-in & matches.
- First to 3+2 means first to 3, win by 2: at 3-2 play continues until one side leads by 2. Captains type the final score and impossible scores are refused. The First to choices are set in Admin → Platform.
- Without VIP a player can have one unfinished match at a time (a pop-up links to it); VIP players can have more (tournament matches never count).
- One win streak across every match type; any loss ends it unless a Streak Shield (Shop → Profile tools) protects it.
- Stickers: ten meme stickers in the Shop, sent only in match chat from the button next to Send.
- Tournaments: in a Single Elimination with an odd number of players, a new player can join after the start and take a waiting player's slot; that match starts right away as "1v1 Tournament" and round 2 waits until nobody is waiting or the late-join window ends (staff setting; staff can close it early). Matches that start right away have a no-show claim: after 7 minutes a captain can claim it and the other side has 3 minutes to press "I'm here". Tournament rules can add to or replace the normal rules.
- VIP perks page (/vip): tip and gift, shiny golden username with a style choice, display name any time, quicker result reporting, giveaways (/giveaways, drawn automatically), priority support (first in the staff queue, marked VIP on the website and in Discord) and several matches at once. Shop → Profile tools: Reset Stats, Reset Earnings, Reset All, Unlink Game Account and Streak Shield. Every price is set in Admin → Platform → Shop & VIP.
- Every drop-down and control uses the site style; yellow buttons and selected states use the site blue (gold stays for Tokens, prizes, medals and VIP). Pop-ups explain blocked actions. Support text is larger. Join by code explains where the code comes from and the creator can copy an invite link. The footer has a settings search: typing "a" lists every setting or option containing "a".

## Piece 11 additions

- Match room: the game badge is gone from the header tiles. When one captain reports a result and the other reports nothing, the report counts after 10 minutes (5 minutes when the reporter has VIP; both in Admin → Platform → Shop & VIP). An open staff call sends it to staff review instead.
- The owner can give anyone any avatar, title, border or sticker (or everything at once) from the player's "Give items" card; Mods with the Profile items permission can give single items. Borders show on the profile and in the top-right header pill, which now shows the avatar. Every new player gets one of five random common starter avatars.
- Protection (Admin → Security, owner only):
  - Front door: a request filter drops exploit probes and scanner traffic, addresses that keep hitting limits are blocked for 15 minutes, slow connections are cut, and each address may hold 80 connections.
  - Limits: per address (pages, actions and sign-ins) and per player per action, tighter on Wallet, Shop and VIP.
  - Forms and pages: forms posted from other websites are refused (Origin check). Pages run under a strict Content-Security-Policy with a fresh nonce on every response.
  - Tokens: every state-changing request runs on its own after its body is read, so double spends, double joins and double payouts cannot happen. A double-clicked form runs once. Ledger amounts must be whole cents. Every transaction is sealed in an HMAC chain (LEDGER_SECRET), so hand edits or an older db.json are detected and Token actions pause.
  - Integrity check: every 5 minutes it looks for duplicated money and alerts the owner on the site and by TokenBlox Bot DM.
  - Sign-in and accounts: Discord-only sign-in refuses bot accounts and Discord accounts younger than the minimum age, and limits new accounts per network per day. Sessions are stored hashed, and staff sessions end after quiet hours.
  - Staff limits: staff Token creation has a daily limit, and staff cannot credit their own connection or redeem their own gift cards.
  - Backups: hourly and daily gzip backups go to BACKUP_DIR; a missing or broken db.json is restored from the newest good backup automatically. To restore by hand, run `node scripts/restore-backup.js <file>`.
  - The page also lists the edge setup (Cloudflare) that a real DDoS needs.

## Piece 12: account setup with Roblox through Bloxlink

- New players finish account setup before using the rest of TokenBlox. Steps: Discord (at sign-in) → platform & region → Roblox account → ready. Until then every page and action answers "You need to complete your account setup before continuing." and leads back to setup. Setup, support, rules, terms, privacy and signing out stay open. Progress is saved after each step, so a refresh does not start over. Players who already had an account when this arrived, and staff, are never held back.
- The Roblox step asks Bloxlink (server-side, with the signed-in Discord ID) which Roblox account the player verified, and shows its avatar, username and profile link. The player answers "Is this the Roblox account you want to connect to your TokenBlox profile?" with Confirm Account or Try Again. Confirm Account opens a last check that names the unlink fee. Only Confirm & Connect links it, and linking is free. Not verified: step-by-step Bloxlink instructions and Check Again (at most every 10 seconds). Bloxlink failing: Check Again or Continue for now, so nobody is stuck; Roblox can be connected later in Settings, which uses the same confirmation. Accounts already linked to another player are shown as taken and refused. A connected account is never replaced.
- Disconnecting Roblox costs the Shop's Unlink Game Account price, now 3 Tokens by default (Admin → Platform → Shop & VIP). A saved price still on the old 2-Token default moves to 3 once. The confirmation, 24-hour relink wait and active-match rule are unchanged.

## Real visitor addresses (Cloudflare + Railway)

Railway reaches the app from internal addresses (100.64.0.0/10). These are never treated as a visitor, never blocked or banned, never stored as a player's address and never compared in the same-connection checks. With Cloudflare in front, set `TRUST_PROXY=cloudflare` and `CF_EDGE_SECRET`, and add a Cloudflare Transform Rule that sets the request header `X-TokenBlox-Edge` to that secret. Cloudflare's `CF-Connecting-IP` is believed only on requests carrying the secret. A request without it gets no visitor address from any header (not even Railway's `X-Real-IP`), so nothing forged by someone calling the Railway address directly can matter. `CF_EDGE_REQUIRED=1` then refuses all traffic that bypasses Cloudflare, except TokenBlox Bot's API (key-protected) and `/healthz`. Tests: `npm run test:clientip`.

## Staff controls for linked accounts

Admin → Players → open a player → **Linked accounts** (permission "Linked accounts", owner always; on existing sites the owner ticks it for Mods in Admin → Roles):
- **Disconnect** Roblox, Twitch, X or all of them at any time, with a reason the player sees. There is no unlink fee and no relink wait for the player, and it works even during a match.
- **Block connecting** one service or all of them for 1 hour, 24 hours, 7 days, 30 days, or until removed (a "timeout"). You can also block as part of Disconnect. A block stops Connect, the Twitch/X sign-in callback, and the Roblox confirmation and setup step. A blocked new player can still finish setup, so nobody is stuck.
- **Remove a block** at any time.

The player is notified each time, and every action is in the audit log and Owner window. Staff can only act on players ranked below them.

## Environment setup

Copy .env.example to .env. Required Discord login values:

DISCORD_CLIENT_ID=
DISCORD_CLIENT_SECRET=
DISCORD_GUILD_ID=
DISCORD_VERIFIED_ROLE_ID=        # only needed when Admin → Platform requires the verified role
DISCORD_OWNER_ID=                # the owner's Discord ID (the owner role); otherwise the first staff account
DISCORD_REDIRECT_URI=http://localhost:3000/auth/discord/callback
DISCORD_INVITE_URL=

For website <-> TokenBlox Bot support synchronization, use the same private random BOT_API_KEY in both website and bot .env files.

Optional account linking. Set PUBLIC_URL to the address players use (for example https://tokenblox.site); Twitch and X build their callback addresses from it. Then:

- Roblox (through Bloxlink): set BLOXLINK_API_KEY (a Bloxlink server API key for the TokenBlox Discord server) and DISCORD_GUILD_ID. Connect looks up the Roblox account the player verified with Bloxlink (`/verify` in Discord) and reads its public username and avatar from Roblox; players who are not verified get instructions. Unlinking keeps the Unlink Game Account fee and the 24-hour wait.
- Twitch: create an app at dev.twitch.tv/console, register PUBLIC_URL/connections/twitch/callback, and set TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET.
- X (Twitter): in developer.x.com open your app → User authentication settings, turn on OAuth 2.0 with type "Web App" and Read permission, register PUBLIC_URL/connections/x/callback, and set X_CLIENT_ID and X_CLIENT_SECRET (the OAuth 2.0 Client ID and Client Secret, not the API key).

Without these keys the Connect buttons explain that linking is not switched on yet.

Never commit or share .env, Discord client secrets, bot tokens, or API keys.

## Run locally

Requires Node.js 20+.

npm install
npm start
npm run check

Then open http://localhost:3000.

## Storage and production boundary

Development data is stored in data/db.json. Existing V8 data is normalized forward to V9.

Real-money features exist behind owner switches (October 2026): Token purchases through NOWPayments (BTC and USDT ERC-20; 1 Token = $1; Plisio was removed, see `docs/financial/NOWPAYMENTS.md`), cash-prize matches (1v1 and 2v2, 10% fee), and Real Money withdrawals paid by hand by the owner in USDT (ERC-20) or BTC. See docs/financial/FINANCIAL_SYSTEM.md and the versioned money terms in lib/terms.js. The V9 match model now supports four-player 2v2 rosters, per-player Token locks, four-player pools, captain result reporting, and split winning-side payouts. Piece 11 added backups, request serialization, a sealed ledger, rate limiting and session protections (see above). Before real money is switched on in production, the owner still needs the legal, licensing, tax and platform reviews listed in the policy report; identity checks are not routine and are only used where a law, a payment provider or a specific compliance requirement needs them.
