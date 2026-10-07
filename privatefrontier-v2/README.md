# PrivateFrontier.gg V5

Private invite-only competitive match platform prototype for **PrivateFrontier.gg**.

This version expands the first MVP with a more complete competitive-platform structure inspired by common skill-match platform patterns, while keeping PrivateFrontier's own dark navy/scarlet esports visual identity.

## V5 features

- Owner-generated one-use invite codes
- Invite-only registration and email/password login
- Password hashing with `scrypt`
- HTTP-only session cookies
- Dark navy/scarlet esports interface
- Discover dashboard with platform stats and open challenges
- 1v1 / 2v2 captain match types
- Match rulesets and First-To score targets
- Four-stage match lifecycle: waiting → ready-up → started → concluded
- Both captains must ready before result reporting becomes available
- Canonical Copy Invite Link button with copied-state feedback
- Match command-center page with status timeline, teams, prize, entry, region, ruleset and support shortcut
- EU / NA / ME regions
- $5 / $10 / $25 / $50 test-credit entries
- Match filters by mode, region and entry
- Locked entries when a challenge is created/joined
- 10% platform fee calculation
- Both sides confirm the winner
- Automatic settlement when reports agree
- Automatic dispute status when reports disagree
- Owner dispute settlement/refund controls
- Player profiles
- Wins, losses, win rate, profit and win-streak statistics
- Leaderboards: Most Earned / Most Profit / Most Wins
- Test wallet and transaction ledger
- Free-entry tournament listings
- Admin tournament creation and tournament registration
- Platform rules page
- Website support center with nine issue categories, match-link/evidence fields and per-user open-request limits
- Owner support queue with match/evidence links and close/reopen controls
- Owner admin panel for invites, disputes, players and events

## Important

This build intentionally has **no real-money, cryptocurrency, card, PayPal, deposit, or withdrawal functionality**. All displayed balances are simulated test credits with no real-world value.

Before any production launch, migrate persistence to PostgreSQL and complete legal, platform-policy, KYC, age-verification and approved payment-provider work separately.

## Run locally

Requires Node.js 20+.

```bash
npm start
```

Then open:

`http://localhost:3000`

### Development owner login

If no environment variables are provided, the app creates:

- Email: `owner@privatefrontier.gg`
- Password: `ChangeMe123!`

Change this before any public deployment.

## First test

1. Log in at `/login` with the owner account.
2. Open `/admin` and generate 2 invite codes.
3. Register two player accounts in separate browser sessions.
4. Create a $10 1v1 challenge with Player A.
5. Join with Player B.
6. Press Ready from both accounts and verify the match moves to started.
7. Copy the match invite link and verify the button changes to `Copied!`.
8. Submit the same winner from both accounts.
9. Verify the winner receives $18 test credits and the test platform fee is $2.
10. Repeat with conflicting reports to test the dispute queue.
11. Open `/support`, submit a match-related request, and verify it appears in `/admin/support`.
12. Create a free-entry tournament from `/admin` and join it from a player account.

## Production work still required

- PostgreSQL instead of local `data/db.json`
- Proper full four-player 2v2 team roster/acceptance flow
- CSRF protection
- Rate limiting and login abuse controls
- Email verification/password reset
- Admin 2FA
- Evidence uploads for disputes
- Audit logs and backups
- Real online-presence tracking if desired
- Approved payment/custody infrastructure only after legal/platform review
- KYC/age/country controls before real-money use
