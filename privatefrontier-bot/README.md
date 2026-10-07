# PrivateFrontier Discord Bot

FrontierBOT V5 expands the support workflow to match the PrivateFrontier V5 website and match system.

## Commands

### General
- `/help`
- `/status`
- `/website`
- `/rules`
- `/botinfo`
- `/permissions`
- `/userinfo [user]`

### Website-ready
These stay prepared for the future PrivateFrontier API. Until the API is connected, they return a clean paused-integration message instead of fake data.
- `/link code`
- `/unlink`
- `/profile [username]`
- `/balance`
- `/leaderboard [category]`
- `/matches [mode] [region]`
- `/match id`
- `/tournaments`

### Support
- `/ticketpanel [channel]` posts the persistent support category selector
- `/support` opens a generic fallback form
- `/report user reason`
- `/case id`
- `/cases [status] [user]`
- `/case_note id note`
- `/case_reply id message`
- Ticket categories: Opponent Not Marking, Opponent Cheating, Settings / Rule Issue, Bug Report, Payment / Withdrawal, Match Issue, Tournament Issue, Account Issue, General Support
- Match-related ticket forms collect and validate a PrivateFrontier match link
- Ticket forms can also collect an optional evidence URL
- Staff can Claim, Close and Reopen support/report cases with buttons
- Staff can keep private notes and send case updates to users
- Support/report spam has a cooldown
- Cases persist in `data/state.json`

### Server setup
- `/setup view`
- `/setup set support_channel logs_channel announcements_channel staff_role`

### Competition staff
- `/matchpost`
- `/tournamentpost`

### Moderation / staff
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

Warnings, moderation history, case notes, cases and server bot configuration persist locally.

## .env

Copy `.env.example` to `.env` and fill in:

```env
DISCORD_TOKEN=your_bot_token
DISCORD_CLIENT_ID=your_application_id
DISCORD_GUILD_ID=your_test_server_id
BOT_OWNER_ID=your_discord_user_id_optional

PRIVATEFRONTIER_URL=http://localhost:3000
PRIVATEFRONTIER_API_URL=http://localhost:3000
BOT_API_KEY=
```

Never commit `.env` or share the bot token.

## Run

```bash
npm install
npm start
```

## Bot permissions for all V5 features

Keep **Administrator OFF**. Give the bot only what you actually use:

- View Channels
- Send Messages
- Embed Links
- Read Message History
- Use Application Commands
- Manage Messages — needed for `/purge`
- Moderate Members — needed for `/timeout`
- Kick Members — needed for `/kick`
- Ban Members — needed for `/ban`

Support cases are posted into a configured staff channel, so Manage Channels is not required.

No privileged gateway intents are required for the current V5 command set.

## Website API integration

FrontierBOT still keeps its website-data commands prepared for the private API contract:

- `POST /api/bot/link`
- `POST /api/bot/unlink`
- `GET /api/bot/me`
- `GET /api/bot/profile`
- `GET /api/bot/leaderboard`
- `GET /api/bot/matches`
- `GET /api/bot/matches/:id`
- `GET /api/bot/tournaments`
