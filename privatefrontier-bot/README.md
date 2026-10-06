# PrivateFrontier Discord Bot

This is the custom PrivateFrontier Discord bot. It is kept in its own folder so website development can stay paused while the Discord side is built.

## Current commands

**General**
- `/help`
- `/status`
- `/website`

**Account**
- `/link code`
- `/unlink`
- `/profile [username]`
- `/balance`

**Competition**
- `/leaderboard [category]`
- `/matches [mode] [region]`
- `/match id`
- `/tournaments`

**Staff**
- `/announce title message` — requires Manage Server

## Website integration

The bot itself can run now. Commands that require website data are already wired to a private API contract, but the website API endpoints are intentionally not being added while website work is paused.

Until that integration is added, those commands respond with a clear “website connection comes next” message instead of fake data.

Expected future endpoints:

- `POST /api/bot/link`
- `POST /api/bot/unlink`
- `GET /api/bot/me`
- `GET /api/bot/profile`
- `GET /api/bot/leaderboard`
- `GET /api/bot/matches`
- `GET /api/bot/matches/:id`
- `GET /api/bot/tournaments`

## Setup

1. Create an app in the Discord Developer Portal.
2. Add a Bot to the app.
3. Copy the Bot Token.
4. Copy the Application / Client ID.
5. In Discord, enable Developer Mode and copy your server ID.
6. Copy `.env.example` to `.env`.
7. Fill in the values.

```env
DISCORD_TOKEN=your_bot_token
DISCORD_CLIENT_ID=your_application_id
DISCORD_GUILD_ID=your_test_server_id

PRIVATEFRONTIER_URL=http://localhost:3000
PRIVATEFRONTIER_API_URL=http://localhost:3000
BOT_API_KEY=
```

Never put your real bot token in GitHub or send it in a public message.

Then run:

```bash
npm install
npm start
```

Keeping `DISCORD_GUILD_ID` set while testing makes command updates appear in that server immediately. Later, it can be removed to register global commands.

## Current permissions

The bot currently needs:

- View Channels
- Send Messages
- Embed Links
- Use Application Commands

`/announce` is additionally limited to members with Manage Server.
