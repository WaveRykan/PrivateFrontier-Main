# TokenBlox Bot V9

TokenBlox Bot V9 provides TokenBlox moderation, competition utilities, and the Discord side of the live support system.

## V9 support behavior

- New tickets first wait as a card in a queue room, with **Claim Ticket**, **On Hold** and **Close Without Claiming** buttons:
  - **Matchmaking** room (`TICKET_ROOM_MATCHMAKING`, default `1557704728857546873`): Opponent Not Marking, Opponent Cheating, Match Issue and Settings / Rule Issue.
  - **Tournament** room (`TICKET_ROOM_TOURNAMENT`, default `1557732263108812910`): Tournament Issue.
  - **System** room (`TICKET_ROOM_SYSTEM`, default `1557734705636442173`): Bug Report, Payment / Withdrawal, General Support and Account Issue.
- **Claim Ticket** removes the card and opens a private room with only the player and the staff member who claimed it. No staff roles are added. A takeover or unclaim swaps that staff member.
- **On Hold** keeps the ticket open. Otherwise a ticket nobody claims closes after 30 minutes.
- **Close Without Claiming** asks for a reason, and the player sees it.
- When a ticket is resolved, its room is closed: the player can no longer write, and the room is renamed `closed-…`. Resolving always needs a category and a written reason.
- If a queue room cannot be found, cards go to the configured support channel, but never to a public one (choose a staff-only support channel in `/setup set`).
- Website <-> Discord replies stay synchronized.
- Discord attachments can appear on the website; safe website attachments are retrieved through the authenticated bot API and posted to Discord.
- Staff can Claim Ticket; configured higher-ups can Take Over a claimed ticket.
- Staff Resolve Ticket requires a resolution category and written reason.
- Resolution details synchronize to the website.
- Existing 30-second Emergency Escalation, higher-up review, emergency misuse warning, and reviewed reopen-request workflows remain.
- Reopen requests go to the reopen review room and must be approved/denied by staff. The room is `/setup set reopen_channel`, else `TICKET_ROOM_REOPEN`; only when neither is set does the bot create a private #reopen-requests room itself. Set `TICKET_ROOM_REOPEN` before the bot starts on a new server so it never makes a second room.
- The queue rooms, the reopen room and the ban appeal review room are made staff only on start and after `/setup set` (needs the staff role in `/setup`).

## Ban appeals

- `/appealpanel channel:#ban-appeal` posts the panel. **Appeal Account Ban** is for members whose TokenBlox account is blocked or suspended.
- People banned from the Discord server cannot see the server: they appeal at `<website>/appeal`, signing in with Discord (identify only, works while banned). `/ban` DMs the member that link before banning.
- Each appeal becomes a review card in the appeal review room (`/setup set appeal_review_channel`, else the system ticket room; never a public channel) with **Approve Appeal** / **Reject Appeal**. Both ask for a reason. The website decides: the staff member's linked TokenBlox account needs the Suspend and ban permission; a Discord role alone is not enough. Staff can also decide on the website (Admin → Ban appeals).
- For a Discord ban the bot first confirms the ban (Approve stays disabled until then; a person who is not banned has their appeal closed) and unbans after an approval. Every step goes to the logs channel, and the person gets the decision and reason by DM when Discord allows it (and always on the appeal page).
- Legacy V8 thread-linked tickets remain sync-compatible.
- If a linked ticket room is deleted (Discord error 10003), TokenBlox Bot tells the website, which clears the link; the next sync creates a fresh room and delivers any website replies that never arrived.
- A website reply that was posted but whose delivery acknowledgement failed is only re-acknowledged on the next sync, never posted twice.
- Every outbox poll counts as a heartbeat: Admin → Overview and the Support queue show whether TokenBlox Bot is online.

## Announcement Channels

Giveaway and tournament announcements (channels set on the website: Admin → Platform → Discord announcements) can go to Discord Announcement Channels: posting, editing results and updates, and buttons work as in text channels. Private tournament alert threads cannot be made in an Announcement Channel, so set a normal text channel as the **Tournament alerts channel** there. `/announce`, `/matchpost`, `/tournamentpost` and `/setup set announcements_channel` accept Announcement Channels.

## Discord usernames

Every 10 minutes TokenBlox Bot asks the website which accounts have not been checked for 6 hours, looks them up on Discord and reports their current usernames, so players never edit their Discord name on the website.

## Discord DMs

Every 5 seconds TokenBlox Bot asks the website for important new notifications (match joined, you were challenged, support replies, tournament check-in and start) and sends each one as a DM with an "Open on TokenBlox" button. Each notification is sent at most once. If a player has DMs from server members turned off, the website records that and does not retry. Players can switch DMs off in Settings → Notification preferences. Nothing to configure beyond BOT_API_KEY; restart TokenBlox Bot after updating.

## Commands

General: /help, /status, /website, /rules, /botinfo, /permissions, /userinfo
Website-connected: /profile, /balance, /leaderboard, /matches, /match, /tournaments
Staff cases: /case, /cases, /case_note, /case_reply
Setup: /setup view and /setup set support_channel logs_channel announcements_channel staff_role higher_ups_role
Competition: /matchpost, /tournamentpost
Moderation: /warn, /warnings, /clearwarnings, /modhistory, /timeout, /untimeout, /kick, /ban, /unban, /purge, /announce, /maintenance

## Environment

DISCORD_TOKEN=
DISCORD_CLIENT_ID=
DISCORD_GUILD_ID=
DISCORD_VERIFIED_ROLE_ID=
DISCORD_MESSAGE_CONTENT_INTENT=false
TICKET_ROOM_MATCHMAKING=1557704728857546873
TICKET_ROOM_TOURNAMENT=1557732263108812910
TICKET_ROOM_SYSTEM=1557734705636442173
TICKET_ROOM_REOPEN=
BOT_OWNER_ID=

PRIVATEFRONTIER_URL=http://localhost:3000
PRIVATEFRONTIER_API_URL=http://localhost:3000
BOT_API_KEY=

Use the same private BOT_API_KEY as the website. Never commit or share the bot token or API key.

For normal Discord ticket-room messages to sync to the website, enable Message Content Intent in the Discord Developer Portal, set DISCORD_MESSAGE_CONTENT_INTENT=true, then restart TokenBlox Bot.

## Required bot permissions

Administrator is not required. Give TokenBlox Bot View Channels, Send Messages, Embed Links, Read Message History, Manage Channels, Manage Roles, Use Application Commands, Manage Messages, Moderate Members, Kick Members, and Ban Members.

Manage Channels and Manage Roles are required for private ticket rooms and permission overwrite changes. Ban Members is also needed to check and lift bans for ban appeals.

## Run

Requires Node.js 24.17+.

npm install
npm start
node --check src/index.js
node --check src/storage.js
