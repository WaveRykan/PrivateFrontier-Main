# PrivateFrontier.gg V6

PrivateFrontier is an invite-only / Discord-gated competitive match platform for the Frontier Roblox game.

## V6 highlights

- Discord OAuth is the only website login method
- Users must be in the configured Discord server
- Users must hold the configured verified role
- Legacy email/password sessions are rejected
- Optional owner Discord ID links the first owner/admin account to Discord
- Existing account bans and IP restrictions still apply
- 1v1 / 2v2 matches
- EU / NA / ME regions
- First-To 3 / 5 / 7
- Standard / Competitive rulesets
- Waiting → Ready Up → Match Started → Match Concluded lifecycle
- Both captains must ready before result reporting
- Copy Invite Link button
- 10% test platform fee
- Two-sided result confirmation and dispute handling
- Persistent player teams
  - create team
  - invite verified players
  - accept / decline invites
  - remove members
  - leave teams
  - delete owned teams
- Discord-verified profile badge
- Website support center with nine categories
- Match-related support can require the exact match link
- Evidence is Streamable-only
- Support conversations sync between the website and Discord ticket threads
- Website replies are posted into the Discord thread
- Human staff replies typed in the Discord thread appear on the website
- Owner support queue
- Player moderation, profile visibility and IP/account restrictions
- Test wallet, ledger, tournaments and leaderboards

## Important

This build intentionally has **no real-money, cryptocurrency, card, PayPal, deposit, or withdrawal functionality**. All displayed balances are simulated test credits with no real-world value.

Before any production launch, migrate persistence to a production database and complete legal, platform-policy, KYC, age-verification, security and approved payment-provider work separately.

## Environment setup

Copy `.env.example` to `.env`.

Required for Discord login:

```env
DISCORD_CLIENT_ID=
DISCORD_CLIENT_SECRET=
DISCORD_GUILD_ID=
DISCORD_VERIFIED_ROLE_ID=
DISCORD_OWNER_ID=
DISCORD_REDIRECT_URI=http://localhost:3000/auth/discord/callback
DISCORD_INVITE_URL=
```

For website ↔ FrontierBOT support synchronization, use the same private random value in both the website and bot:

```env
BOT_API_KEY=
```

Never commit `.env`, Discord client secrets, bot tokens, or API keys.

### Discord Developer Portal

Register this redirect URL for local development:

```text
http://localhost:3000/auth/discord/callback
```

The website requests Discord OAuth scopes:

- `identify`
- `guilds.members.read`

The second scope is used to verify the signing-in user is a member of the required Discord server and has the configured verified role.

## Run locally

Requires Node.js 20+.

```bash
npm install
npm start
```

Then open:

```text
http://localhost:3000
```

## Owner migration

If your old local database already contains the owner/admin account, set `DISCORD_OWNER_ID` to the owner's Discord user ID before the first V6 Discord login. V6 will attach that Discord account to the existing admin record.

Legacy website sessions without a linked Discord ID are invalidated automatically.

## Support sync

The website is the source of truth for synced support tickets.

When a website ticket is created:

1. FrontierBOT polls the private bot API.
2. It posts the ticket into the configured Discord support channel.
3. It creates a thread for that ticket.
4. Website replies are relayed into the thread.
5. Staff messages typed in that thread are written back to the website conversation.

The bot and website must both be running, both must use the same `BOT_API_KEY`, and FrontierBOT must have its support channel configured.

## Current storage

Development data is stored in `data/db.json`.

For production, replace the local JSON file with a real transactional database before scaling or enabling sensitive functionality.

## Production work still required

- PostgreSQL or another production database
- CSRF protection
- stronger rate limiting and abuse controls
- production session hardening
- admin 2FA / stronger admin controls
- audit logs and backups
- full multi-player 2v2 roster enforcement inside matches
- production hosting for website and bot
- approved payment/custody infrastructure only after legal/platform review
- KYC / age / country controls before any real-money use
