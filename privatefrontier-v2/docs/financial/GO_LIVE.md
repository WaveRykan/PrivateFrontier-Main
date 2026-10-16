# Payments and withdrawals: going live

What the owner sets up to switch on, in order, NOWPayments purchases (BTC, USDT ERC-20, SOL, USDC and USDT on
Solana) and automatic withdrawals (BTC and USDT ERC-20). Everything below is configuration: the code is
done and tested. Nothing is switched on by a deploy: each step is the owner's.

Details: `NOWPAYMENTS.md` (purchases), `AUTO_PAYOUTS.md` (withdrawals), `FINANCIAL_SYSTEM.md`.

## 1. Accounts and approvals (outside TokenBlox)

| What | Needed for |
|---|---|
| **NOWPayments written merchant approval** for TokenBlox's business (paid skill-based competitions, tournaments, withdrawable winnings) | `NOWPAYMENTS_PUBLIC=1` (players buying). Before it, only the owner can buy (`NOWPAYMENTS_OWNER_TEST=1`). |
| NOWPayments dashboard: payout wallet per coin (BTC, USDT ERC-20, SOL, USDC Solana, USDT Solana), the five coins enabled, IPN secret, IPN callback `https://tokenblox.site/api/payments/webhook/nowpayments` | purchases |
| **AWS account**: two KMS keys `ECC_SECG_P256K1`, usage `SIGN_VERIFY` (USDT wallet, Bitcoin wallet), and an IAM user allowed only `kms:Sign` and `kms:GetPublicKey` on those two keys | automatic withdrawals (the payout wallets' keys never leave AWS) |
| Node providers: an Ethereum mainnet RPC (for example Alchemy or Infura; ideally two, a different one for the signer), two Esplora Bitcoin APIs (mempool.space and blockstream.info work without keys), Helius for Solana | settlement checks, payouts, reserve check |
| Cloudflare in front of tokenblox.site, a rule that skips challenges on `/api/payments/webhook/nowpayments`, and the `X-TokenBlox-Edge` header rule | buyer countries (Token sales checklist), notifications |

## 2. Railway: the website service (existing)

Already there: `NODE_ENV=production`, `PUBLIC_URL=https://tokenblox.site`, the `data/` volume, and the ledger key.

**The ledger key must never change.** It is `LEDGER_SECRET` when that is set (16+ characters), otherwise
`data/ledger.key` on the volume. Every Token entry is sealed with it and the two-step codes and stored
gift card codes are encrypted with keys derived from it. Never set `LEDGER_SECRET` to a new value: to move
the key out of the data folder, set it to exactly the contents of `data/ledger.key`. If it is set, never
delete it. Since this release the site refuses to make a new key for data that was already sealed, and
reports `LEDGER_SECRET` that differs from `data/ledger.key` as critical in Admin → Security.
Never set in production: `TOKENBLOX_SANDBOX`, `TESTPAY_WEBHOOK_SECRET`, any `*_TEST_*` / `*_API_BASE` variable.

| Variable | Value |
|---|---|
| `NOWPAYMENTS_API_KEY`, `NOWPAYMENTS_IPN_SECRET` | from the NOWPayments dashboard (secret) |
| `NOWPAYMENTS_BTC_ADDRESS`, `NOWPAYMENTS_USDT_ADDRESS` | the BTC and USDT ERC-20 payout wallets set in NOWPayments |
| `NOWPAYMENTS_SOLANA_ADDRESS` (or `_SOL_`, `_USDC_SOL_`, `_USDT_SOL_ADDRESS`) | the Solana payout wallet set in NOWPayments |
| `SOL_RPC_URL` | Helius mainnet URL (secret: holds the key) |
| `NOWPAYMENTS_OWNER_TEST=1`, later `NOWPAYMENTS_PUBLIC=1` | owner-only test first; public only after the written approval |
| `ETH_RPC_URL` (`ETH_RPC_URL_2` optional), `BTC_API_URL`, `BTC_API_URL_2` | chain readers: NOWPayments settlement proof and the reserve check |
| `FINANCE_DATABASE_URL` | `${{Postgres.DATABASE_URL}}` (Railway reference variable; the private `postgres.railway.internal` address needs no SSL). On the first start the existing money records are imported. |
| `TRUST_PROXY=cloudflare`, `CF_EDGE_SECRET` | trusted buyer country |
| `AUTO_PAYOUTS=1`, `AUTO_PAYOUT_NETWORK=mainnet` | automatic withdrawals |
| `SIGNER_URL`, `SIGNER_API_SECRET` | `http://<signer service name>.railway.internal:8790`; the same 32+ character random secret as the signer (secret) |
| `AUTO_PAYOUT_ETH_RPC_URL`, `AUTO_PAYOUT_ETH_ADDRESS` | an Ethereum mainnet node; the USDT payout wallet's address (section 3) |
| `AUTO_PAYOUT_BTC_API_URL`, `AUTO_PAYOUT_BTC_API_URL_2`, `AUTO_PAYOUT_BTC_ADDRESS` | two Esplora APIs; the Bitcoin payout wallet's address (section 3) |

Manual payouts (`PAYOUTS_MANUAL_USDT`, `PAYOUT_FROM_ADDRESS`, `PAYOUTS_MANUAL_BTC`, `PAYOUT_BTC_FROM_ADDRESSES`)
stay optional as the fallback, with their own wallets (never the automatic ones).

## 3. Railway: the payout signer service (new)

New service from this repository, **root directory `privatefrontier-signer`** (`railway.json`: one replica,
`node src/server.js`), **no public domain**, a volume mounted at `/data`.

| Variable | Value |
|---|---|
| `SIGNER_NETWORK=mainnet`, `SIGNER_KEY_BACKEND=aws-kms` | |
| `SIGNER_API_SECRET` | the same secret as the website's (secret) |
| `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` | the IAM user of section 1 (secret) |
| `SIGNER_KMS_ETH_KEY_ID`, `SIGNER_KMS_BTC_KEY_ID` | the two KMS key ids or ARNs |
| `SIGNER_ETH_ADDRESS`, `SIGNER_BTC_ADDRESS` | printed by `node scripts/wallet-addresses.js` in the service's shell (read only: it asks KMS for the public keys) |
| `SIGNER_ETH_RPC_URL`, `SIGNER_BTC_API_URL` | its own Ethereum node and Esplora API |
| `SIGNER_DATA_DIR=/data` | the volume |

The signer refuses to start on mainnet until both addresses are pinned. To read them the first time:
set the service's start command to `node scripts/wallet-addresses.js && sleep infinity`, deploy, copy the
two addresses from the deploy log (public addresses only), set `SIGNER_ETH_ADDRESS` / `SIGNER_BTC_ADDRESS`,
then put the start command back to `node src/server.js`. The log then shows
`[signer] listening on :::8790 (mainnet, aws-kms)`.

On the website, Railway reference variables avoid copying: `SIGNER_URL=http://${{<signer service>.RAILWAY_PRIVATE_DOMAIN}}:8790`
and `SIGNER_API_SECRET=${{<signer service>.SIGNER_API_SECRET}}`. The signer's secret is its own; never reuse
`LEDGER_SECRET` (or any other secret) for it.

The same two addresses go into the website's `AUTO_PAYOUT_ETH_ADDRESS` and `AUTO_PAYOUT_BTC_ADDRESS`.
Then fund the wallets from TokenBlox's holdings: USDT plus a little ETH for network fees, and Bitcoin. The
amount is the owner's choice; a wallet without enough makes payouts wait (the owner is told).

## 4. In TokenBlox (owner, two-step codes)

1. Admin → Finance → NOWPayments: each coin shows its wallet and a set-up settlement check. Buy the smallest
   package with each of the five options (`NOWPAYMENTS_OWNER_TEST=1`) and check each is credited and settles.
2. Admin → Countries: the countries allowed to buy Tokens, play cash matches and withdraw.
3. Admin → Finance → Token sales: every checklist item green, then switch Token sales on (purchases for players
   need `NOWPAYMENTS_PUBLIC=1`).
4. Admin → Finance → launch checklist all green (Token price, reserves, live payment provider, payouts, a cash
   country, PostgreSQL, owner two-step codes), then real money on: cash matches and withdrawals open.
5. Admin → Finance → Automatic payouts: the signer shows `mainnet`, both wallets and balances; **Turn on**.
   From then on approved BTC and USDT withdrawals are sent automatically. STOP is on the same panel.

Bonus Tokens stay OFF (Admin → Finance → Players) until the owner switches them on; balances are kept either way.
