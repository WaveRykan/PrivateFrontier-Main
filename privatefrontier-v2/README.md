# PrivateFrontier.gg V9

PrivateFrontier is a private, Discord-gated competitive match platform for the Frontier Roblox game. V9 builds on the V8 Discord support system and adds the competitive-platform foundation.

## V9 systems

- Discord OAuth + Verified-role gating and first-login PC/Mobile/Both + EU/NA/ME onboarding.
- Separate PrivateFrontier username, display name, and Discord username, with a 24-hour display-name change cooldown and security notification.
- Private player markers and notes that only the marker owner can see; no player-blocking feature.
- Recent opponents, sessions/devices, security alerts, notifications and unread indicators.
- Token ledger with unique transaction IDs, available/locked balances, refunds, prizes, referral rewards, admin adjustments, future Roblox unlink fees, and an original PrivateFrontier Token mark in the UI.
- 10% platform fee fixed in V9. Example: two 0.5 Token entries -> 1.00 pool -> 0.10 fee -> 0.90 winner payout.
- Entry presets 0.5 / 1 / 2 / 5 / 10, custom amount, All In confirmation, and owner-configurable min/max limits.
- Public/private-code matches, code expiry/regeneration, Quick Match based on each captain's last settled round, two saved/favorite presets, remembered filters, rematches, and spectator privacy.
- PC / Mobile / Both preference, with optional strict platform lock.
- Ready check, server-backed timers, pre-start cancellation/refund, live player chat, permanent activity timeline, and two-sided cancel voting.
- Result reporting unlocks after 2 minutes. Conflicting reports start a 3-minute Streamable evidence round.
- One proof vs no proof can settle on timeout; both or neither go to staff review. Staff can pause, extend evidence by 1–3 minutes, request another evidence round, award a side, or no-contest/refund with a required reason.
- Support controls both outside and inside live chat, required staff resolution category/reason, immutable resolution transcript snapshots plus live transcripts, feedback, duplicate/cooldown protection, reopen/emergency flows, and website<->Discord sync.
- Safe website support attachments: PNG/JPEG/WEBP/GIF/PDF/plain text, maximum 5 files and about 15 MB total, signature validation, private authenticated retrieval for FrontierBOT.
- Teams with Owner / Captain / Member roles, expiring invites, activity log, and ownership transfer.
- Connections: Discord is required; Roblox and Twitch link through their official sign-in (see Piece 7). Unlinking Roblox costs 2 Tokens and waits 24 hours before a new Roblox account can be linked.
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
- Open public matches expire after 60 minutes (Admin → Platform) and refund the creator. Two accounts on the same internet connection cannot play each other unless staff allow it per player.
- New match room (steps, team cards, "What to do now"), step-by-step Create match with custom entry, Your matches shows the last 5, and a monthly Match history page.
- New PF coin, sharper and easier-to-read design across the site.
- Connect and disconnect Roblox/Twitch from Profile or Settings → Connections (needs the keys below). Admin can require a linked Roblox account to play.
- Skill rating with ranks (Bronze → Champion after 5 placement matches), reliability score, achievements that unlock profile items, monthly leaderboard (default) and a Rating leaderboard.
- Challenge a player from their profile: a private match only they can join or decline.
- Several games: Admin → Platform → Games. Players only see a game picker when more than one game is switched on.
- FrontierBOT sends important notifications (match joined, challenges, support replies, tournament start) as Discord DMs; players can turn this off in Settings.

## Environment setup

Copy .env.example to .env. Required Discord login values:

DISCORD_CLIENT_ID=
DISCORD_CLIENT_SECRET=
DISCORD_GUILD_ID=
DISCORD_VERIFIED_ROLE_ID=
DISCORD_OWNER_ID=
DISCORD_REDIRECT_URI=http://localhost:3000/auth/discord/callback
DISCORD_INVITE_URL=

For website <-> FrontierBOT support synchronization, use the same private random BOT_API_KEY in both website and bot .env files.

Optional account linking. Set PUBLIC_URL to the address players use (for example https://privatefrontier.gg), then:

- Roblox: create an OAuth 2.0 app at create.roblox.com → Credentials with scopes openid and profile, register the redirect PUBLIC_URL/connections/roblox/callback, and set ROBLOX_CLIENT_ID and ROBLOX_CLIENT_SECRET.
- Twitch: create an app at dev.twitch.tv/console, register PUBLIC_URL/connections/twitch/callback, and set TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET.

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

V9 intentionally does not enable real-money or crypto deposits/withdrawals. The V9 match model now supports four-player 2v2 rosters, per-player Token locks, four-player pools, captain result reporting, and split winning-side payouts. Before any production use involving money, the project still needs a production transactional database, backups, stronger production rate limiting/session protections, legal/platform review, approved payment/custody infrastructure, and KYC/age/country controls where required.
