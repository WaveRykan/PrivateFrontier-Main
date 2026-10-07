# PrivateFrontier Discord Bot V7

FrontierBOT V7 provides moderation, competition utilities and a support system that synchronizes live conversations with the PrivateFrontier website.

## Support

- `/ticketpanel [channel]` posts the persistent category selector
- `/support` opens the same category selector privately
- Categories:
  - Opponent Not Marking
  - Opponent Cheating
  - Settings / Rule Issue
  - Bug Report
  - Payment / Withdrawal
  - Match Issue
  - Tournament Issue
  - Account Issue
  - General Support
- Match-specific categories require a PrivateFrontier match link
- Optional evidence must be a Streamable link
- Verified-role gating is supported
- When the website API is connected, Discord tickets become website support requests
- Website-created requests generate a separate private Discord ticket channel
- Website replies are relayed into the matching Discord ticket channel
- Messages typed by the player or staff in that ticket channel are relayed back to the website
- Staff can **Claim Ticket** inside the room
- Staff or the ticket owner can choose **Resolve Ticket**, followed by a confirmation warning
- Resolving locks the ticket owner from sending messages and starts a 30-second **Emergency Escalation** window
- Emergency escalation is ticket-owner-only, warns against misuse, reopens the room, and pings the configured higher-ups role (or server owner fallback)
- Ticket creation asks for a final Yes/No confirmation before opening the room
- Resolved tickets can use **Request Reopen**. The player first confirms they want to request it, then explains why reopening is needed, what changed since resolution, and can add new Streamable evidence.
- A reopen request does **not** reopen the ticket immediately.
- FrontierBOT automatically creates a private **#reopen-requests** room the first time one is needed.
- Staff review each reopen request there with **Approve Reopen** or **Deny Reopen**. Approval reopens the original ticket room; denial keeps it resolved and records the review reason.
- Existing local case tools remain available as fallback when the website API is not configured

## Other commands

General:
- `/help`
- `/status`
- `/website`
- `/rules`
- `/botinfo`
- `/permissions`
- `/userinfo [user]`

Website-connected:
- `/profile [username]`
- `/balance`
- `/leaderboard [category]`
- `/matches [mode] [region]`
- `/match id`
- `/tournaments`

Website accounts are linked automatically by Discord OAuth; manual `/link` and `/unlink` commands are no longer used.

Staff cases:
- `/case id`
- `/cases [status] [user]`
- `/case_note id note`
- `/case_reply id message`

Server setup:
- `/setup view`
- `/setup set support_channel logs_channel announcements_channel staff_role higher_ups_role`

Competition staff:
- `/matchpost`
- `/tournamentpost`

Moderation:
- `/warn`
- `/warnings`
- `/clearwarnings`
- `/modhistory`
- `/timeout`
- `/untimeout`
- `/kick`
- `/ban`
- `/unban`
- `/purge`
- `/announce`
- `/maintenance`

## .env

Copy `.env.example` to `.env`:

```env
DISCORD_TOKEN=
DISCORD_CLIENT_ID=
DISCORD_GUILD_ID=
DISCORD_VERIFIED_ROLE_ID=
DISCORD_MESSAGE_CONTENT_INTENT=false
BOT_OWNER_ID=

PRIVATEFRONTIER_URL=http://localhost:3000
PRIVATEFRONTIER_API_URL=http://localhost:3000
BOT_API_KEY=
```

Use the same private `BOT_API_KEY` as the website.

Never commit or share your bot token, Discord client secret, or API key.

## Live Discord → website replies

For normal messages typed in synced Discord ticket channels to appear on the website:

1. In the Discord Developer Portal, enable the bot's **Message Content Intent**.
2. Set:
   ```env
   DISCORD_MESSAGE_CONTENT_INTENT=true
   ```
3. Restart FrontierBOT.

If this environment variable is left false, the bot still starts safely and website → Discord support delivery still works, but normal Discord ticket-channel text cannot be mirrored back to the website.

## Bot permissions

Administrator is not required.

Give FrontierBOT:

- View Channels
- Send Messages
- Embed Links
- Read Message History
- Manage Channels — required to create a separate private room for each synced support ticket
- Manage Roles — required to apply private per-ticket permission overwrites
- Use Application Commands
- Manage Messages — for `/purge`
- Moderate Members — for `/timeout`
- Kick Members — for `/kick`
- Ban Members — for `/ban`

The configured support channel acts as the ticket hub. New synced requests create their own private sibling ticket channels. Existing support-channel permission overwrites are copied, and the ticket owner is added to their own room.

## Run

```bash
npm install
npm start
```
