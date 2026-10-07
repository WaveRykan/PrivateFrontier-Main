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

- **Sign-in is Discord-only.** `/` redirects to `/login`; without `DISCORD_CLIENT_ID`,
  `DISCORD_CLIENT_SECRET`, `DISCORD_GUILD_ID` and `DISCORD_VERIFIED_ROLE_ID` the page
  says Discord login is not configured. There is no local password login: invite-code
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

## Verify changes

```bash
docker compose -f docker-compose.base44.yml exec -T web npm run verify   # node --check + smoke tests
curl -s -o /dev/null -w '%{http_code}\n' http://localhost:3000/login
```

`npm run verify` covers syntax checks and the V9 store smoke tests, and needs no
network or database.
