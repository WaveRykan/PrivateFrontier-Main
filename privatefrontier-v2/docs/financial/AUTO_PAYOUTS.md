# Automatic crypto payouts

**Status: ready for mainnet, switched off (October 2026).** Bitcoin and USDT (ERC-20) withdrawals approved under TokenBlox's existing rules are sent automatically once the owner sets it up and turns it on. Until then nothing is sent:

- Nothing runs without `AUTO_PAYOUTS=1`, the signer service, and the owner's ON switch in Admin → Finance (fresh two-step code).
- **Mainnet** (`AUTO_PAYOUT_NETWORK=mainnet`, `SIGNER_NETWORK=mainnet`) pays real coins and runs only with real money (never in sandbox money mode). The signer then starts only with AWS KMS keys, pinned wallet addresses and Tether's own USDT contract on Ethereum (chain 1).
- **Test networks** (`testnet`, `regtest`) pay test coins and run only in sandbox money mode.
- Withdrawals themselves open only when real money is on (Admin → Finance launch checklist).

NOWPayments stays TokenBlox's only payment provider. No payout provider is added: payouts are sent from TokenBlox's own dedicated payout wallets.

---

## 1. What it does

The flow (owner decision, October 2026):

1. A player requests a **USDT (Ethereum, ERC-20)** or **Bitcoin** withdrawal.
2. TokenBlox's **existing** withdrawal rules decide whether staff review it first (`cash.requestWithdrawal`, Withdrawals review, holds, limits, fees, country rules). Automatic payouts add no limit, waiting period or approval of their own.
3. Once the withdrawal is approved, it is **sent automatically**.
4. The blockchain confirms it, and the player sees the result with the transaction.

Only what would be unsafe or unlawful to send is held back (section 5). Those withdrawals go to the owner, who pays them by hand or rejects them, as today.

The manual USDT and BTC payout steps are unchanged, and they remain the fallback. They use separate wallets.

## 2. Architecture

```
 Player ──► Website (privatefrontier-v2)                     Payout signer (privatefrontier-signer)
            • existing withdrawal rules                      • separate service, private network only
            • lib/autoPayout.js: safety checks, HMAC-signed • holds or reaches the two payout keys
              the payout job                    ───────────►  (AWS KMS, non-exportable)
            • broadcasts, verifies on its own   ◄───────────  • its OWN technical checks and records
              nodes (12 / 3 confirmations)      signed answer • signs; never broadcasts
            • books, audit, player status                     • its own chain reads (nonce, coins,
                 │                                              balances, outcome)
                 ▼                                                       │
            Ethereum / Bitcoin (website's nodes)                Ethereum / Bitcoin (signer's nodes)
```

- **Website** (`lib/autoPayout.js`, `lib/sanctions.js`):
  - sends approved withdrawals, after its safety checks;
  - asks the signer;
  - broadcasts the signed transaction to its own nodes;
  - marks it paid only after its own on-chain check, using the existing verifiers `lib/usdtCheck.js` and `lib/btcCheck.js`.

  The website never holds a key.
- **Payout signer** (`privatefrontier-signer/`):
  - a small, separate Node service with no public address;
  - holds, or reaches through AWS KMS, the keys of exactly two wallets: one USDT wallet and one Bitcoin wallet;
  - signs only after its own checks;
  - keeps its own records on its own volume.

  It never broadcasts and never decides that a withdrawal is paid.
- **Authentication between them:**
  - **Requests:** every request is signed with HMAC-SHA256 under `SIGNER_API_SECRET` (method, path, time, a random single-use nonce, and the body's hash). Requests older than 60 seconds, or replayed, are refused.
  - **Answers:** every answer is signed back, so a forged answer is detected.

## 3. The secure BTC signing solution

**Keys never leave the HSM.** For real payouts, each wallet's key is an **AWS KMS asymmetric key** (`ECC_SECG_P256K1`, usage `SIGN_VERIFY`).

- The key is created inside AWS's HSMs and cannot be exported by anyone, including TokenBlox.
- The signer sends KMS only a 32-byte digest (`MessageType: DIGEST`, `ECDSA_SHA_256`) and gets back a signature.
- The signer's AWS credentials allow only `kms:Sign` and `kms:GetPublicKey` on the two key ARNs.
- CloudTrail records every signature independently.
- Google Cloud KMS (`EC_SIGN_SECP256K1_SHA256`, HSM protection level) would work the same way.

**Why a P2WPKH wallet (tb1q… / bc1q…):**
- Managed keys can make ECDSA signatures only. Taproot needs BIP-340 Schnorr signatures, which no cloud HSM offers today.
- P2WPKH is native SegWit: cheap, and its signature digest (BIP 143) commits to every input's amount, so a wrong amount can never be signed into a valid transaction.
- Players can still be paid at any standard address type: P2PKH, P2SH, P2WPKH, P2WSH and Taproot.

**How a Bitcoin payout is signed** (`src/btc.js`, `src/payouts.js`):
1. The signer reads the wallet's confirmed coins from its own Esplora API, chooses coins for the payout, and **saves that choice to disk before signing**. That set of coins is the payout's slot.
2. It builds a version-2 transaction with these outputs:
   - exactly the player's satoshis;
   - change, if any, back to the payout wallet.

   Every input signals replace-by-fee, so the payout can be bumped or cancelled with the same coins.
3. For each input it computes the BIP-143 digest and asks KMS (or the test key) for a signature. KMS may return a "high-S" signature; the signer folds it to low-S, which BIP 62/146 requires.
4. Before anything leaves the service it checks its own result:
   - the inputs are exactly the slot's coins;
   - the outputs pay exactly the player plus change to itself;
   - the fee is as planned, and every signature verifies against the wallet's public key.

   Any mismatch stops the signer.
5. The signer checks the amount independently: it reads the BTC price from two public sources itself and refuses satoshis worth more than the dollars being paid (5% tolerance).

**Ethereum (USDT) is signed the same way.**
- The transaction is EIP-1559 and calls `transfer(to, amount)` on the configured token, signed over its Keccak digest.
- The recovery bit is found from the public key, and the signer checks the result again: sender, chain, nonce, contract and exact call data.

**Test keys.** There is also a `local-test` backend:
- It makes random throw-away keys in the signer's data folder.
- It works on test networks only; mainnet refuses it.
- The KMS backend is implemented and tested against a local KMS stand-in that checks each request's AWS Signature V4 and deliberately returns high-S signatures.
- No AWS account is used.

**A future upgrade** is a 2-of-2 multisig, with the second key in another cloud's KMS or another service. A single compromised service then could not sign at all.

## 4. What the signer checks itself

These are technical and legal protections only; the business rules (limits, review, approvals) are TokenBlox's existing withdrawal rules on the website. The checks use only the signer's own records and its own chain reads.

- **Authentication:** only requests signed with `SIGNER_API_SECRET` within 60 seconds, each nonce once; every answer is signed back.
- **Stop state:** nothing is signed while it is stopped, or while `SIGNER_STOPPED=1` is set.
  - After the website's own stop, the website starts it again when the owner turns automatic payouts on.
  - After an **anomaly** (below) it starts again only once the owner has checked it and set `SIGNER_ACK_ANOMALY=<the anomaly's id>` on the signer service itself. The website cannot override this.
- **Sanctions:**
  - it downloads its own copy of the OFAC SDN list;
  - a missing list, or one older than 48 hours, stops every payout;
  - listed addresses are refused.
- **Destination:**
  - a valid address for the configured network, checksum included;
  - never a TokenBlox payout wallet.
- **Exact amount:** USDT is the exact payout in the token's units. For Bitcoin, the signer reads the BTC price from two public sources itself and refuses satoshis worth more than the dollars being paid (5% tolerance).
- **One unresolved payout per chain:** a new payout is not signed until the previous one is final on the signer's own node.
- **Idempotency:** the same withdrawal id always returns the same signed transaction. The same id with any different detail is refused as a conflict.
- **Anomalies:** a nonce used, or a coin spent, by a transaction the signer did not sign, or a signature that does not check out, stops the signer.
- **Balances and fees:** it refuses before signing when the wallet lacks USDT, ETH for gas, or coins, or when fees are above `SIGNER_ETH_MAX_FEE_GWEI` (50) or `SIGNER_BTC_MAX_FEE_RATE` (50 sat/vB) / `SIGNER_BTC_MAX_FEE_SATS`. Nothing is reserved in that case; the payout waits.

## 5. What the website checks first

Everything the existing withdrawal flow does runs first and decides alone whether a withdrawal needs review (`cash.requestWithdrawal`, Withdrawals review, holds, limits, terms, fees). An approved withdrawal is then sent, except in these cases.

**Not sent automatically** (the owner gets one alert; pay it by hand or reject it in Withdrawals, as today):
- the existing re-check before any payout starts (`cash.payoutBlocker`): a payment hold, a restricted or banned account, or a risk signal after approval. When it clears (for example the hold is lifted), the withdrawal is looked at again and sent;
- the country rules (Admin → Countries) no longer allow withdrawals in the player's country of residence;
- the address is on the sanctions list;
- the payout address was removed or changed since the request;
- the address is a TokenBlox wallet;
- the signer refused it (a conflict or an invalid request).

**Waits and is retried every run:**
- a stale sanctions list (fail closed);
- withdrawals paused (`cash.exitOpen`);
- the Bitcoin price not available;
- the signer refusing for funds, fees or availability.

## 6. Never two payments

The core rule: **each withdrawal owns exactly one slot** (one Ethereum nonce, or one set of Bitcoin coins), saved before anything is signed. Every transaction for that withdrawal uses the same slot: the payout, fee bumps and a cancellation. Two transactions with the same nonce, or spending the same coin, can never both be confirmed.

| Situation | What happens |
|---|---|
| Website crashes after saving "signing" | The next run repeats the same request; the signer returns the transaction it already signed, or signs it now. |
| Answer lost after the signer signed | Same as above: the same transaction comes back. Tested. |
| Signer crashes after saving the slot, or after signing | On restart, the same request is signed with the same nonce or coins, or the same transaction is returned. Tested on real bitcoind. |
| Two job runs at once | The second one skips. Two signer copies on one data folder: the second refuses to start (heartbeat lock). |
| Broadcast fails or times out | The money is already in `payout:in_flight`. The same raw transaction is broadcast again next run; "already known" answers are fine. |
| Stuck transaction | Automatic fee bump after 20 minutes (USDT) or 2 hours (BTC), same slot, at most 4 transactions. Only one can be confirmed. |
| Owner cancels | A transaction with the same slot pays the payout wallet itself. Whichever confirms first wins. |
| Transfer fails on chain (USDT `status 0`, e.g. a frozen address) | Recorded as reverted. The nonce is used and nothing was paid. |
| Same withdrawal sent again with other details | The signer refuses (conflict) and the website stops automatic payouts. |
| Key used outside the signer | The signer detects the foreign nonce or coin spend and stops. |

The money moves to `payout:in_flight` (`cash.markProcessing`) only once a signed transaction exists, and before it is broadcast. The money goes back to the player (`returnToPlayer`, owner + fresh code) only when the website's nodes *and* the signer agree that the slot was used by the cancellation, or by a transfer that failed.

## 7. Confirmations and books

- **USDT:** the existing `usdtCheck.check` on every website node (`AUTO_PAYOUT_ETH_RPC_URL`, and `_2` when set), all of which must agree. The checks are:
  - receipt status success;
  - Transfer logs of the configured token adding up to exactly the payout, to the player's address, from the payout wallet;
  - at least 12 confirmations.
- **Bitcoin:** the existing `btcCheck.checkClaim` on both Esplora APIs. The transaction must:
  - spend only payout-wallet coins;
  - pay the player exactly the locked satoshis, with nothing else but change;
  - be in the same block on both APIs, with at least 3 confirmations.
- **Books:** `cash.applyPayoutResult(..., 'paid', 'auto')` posts the payout as before.
  - The network fee is TokenBlox's cost (`expense:provider_fees`), read from the receipt (gas used × effective gas price, valued at two ETH price sources) or from the transaction's fee in satoshis.
  - The player is never charged it.

## 8. Emergency stop and manual fallback

- **STOP** (Admin → Finance → Automatic payouts):
  - the owner or any withdrawal reviewer can press it, with no code;
  - it takes effect at once: nothing new is signed;
  - the job tells the signer to stop on its next run;
  - payouts already sent keep being checked, and cancellations still work.
- **Automatic stops** ("tripped"):
  - a setup mismatch (signer network, wallets or token differ from the website's pinned values);
  - a signer that is stopped and refuses to start (an anomaly not yet acknowledged);
  - a signing conflict;
  - a transaction that does not match on chain.
- **ON** needs the owner, a fresh two-step code and a reason. If the website had stopped the signer, it is started again on the next run.
- **The signer** also stops on its own `SIGNER_STOPPED=1` variable, and after an anomaly until `SIGNER_ACK_ANOMALY` is set. The website cannot override either.
- **Manual payouts** stay exactly as they are and use their own wallets (`PAYOUT_FROM_ADDRESS`, `PAYOUT_BTC_FROM_ADDRESSES`). The automatic wallets must be different; this is checked.

## 9. What the player sees

- The withdrawal form states who pays the network fee: TokenBlox pays it, and the player receives exactly the payout shown. The existing fee preview ($2 + 5%) is unchanged.
- Status (no times are promised):
  1. requested;
  2. approved, waiting to be sent;
  3. being sent;
  4. "sent, waiting for network confirmations (n of 12)", with the transaction;
  5. paid, with the transaction link.
- Two notifications: "on its way" when broadcast, and the existing "Withdrawal sent" once paid.
- Internal reasons (risk, sanctions, signer messages) are never shown to players.
- While automatic payouts are on, "How withdrawals work" says that some requests are reviewed first and approved withdrawals are sent automatically.

## 10. Configuration

| Signer (its own Railway service, root directory `privatefrontier-signer`) | |
|---|---|
| `SIGNER_NETWORK` | `mainnet` (or `testnet` / `regtest` for tests) |
| `SIGNER_API_SECRET` | 32+ random characters, shared with the website only |
| `SIGNER_KEY_BACKEND` | `aws-kms` (required on mainnet): `AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` (an IAM user limited to `kms:Sign` and `kms:GetPublicKey` on the two keys), `SIGNER_KMS_ETH_KEY_ID`, `SIGNER_KMS_BTC_KEY_ID` |
| `SIGNER_ETH_ADDRESS`, `SIGNER_BTC_ADDRESS` | the wallets' addresses from `node scripts/wallet-addresses.js` (required on mainnet; it refuses to start if a key does not match) |
| `SIGNER_ETH_RPC_URL` | its own Ethereum mainnet node (https; ideally another provider than the website's) |
| `SIGNER_BTC_API_URL` | its own Esplora API (https) |
| `SIGNER_DATA_DIR` | a folder on a Railway volume (for example `/data`) |
| `SIGNER_PORT` | default 8790; on Railway it listens on the private network (`::`) by default |
| `SIGNER_USDT_CONTRACT` | leave empty on mainnet (Tether's contract is the only one accepted); a test token on a test network |
| optional | fee caps (`SIGNER_ETH_MAX_FEE_GWEI` 50, `SIGNER_BTC_MAX_FEE_RATE` 50, `SIGNER_BTC_MAX_FEE_SATS` 20000), `SIGNER_STOPPED=1`, `SIGNER_ACK_ANOMALY` (only after checking an anomaly) |

| Website | |
|---|---|
| `AUTO_PAYOUTS=1`, `AUTO_PAYOUT_NETWORK=mainnet` | mainnet runs only with real money (not in sandbox money mode) |
| `SIGNER_URL`, `SIGNER_API_SECRET` | `http://<signer service>.railway.internal:8790`, the shared secret |
| `AUTO_PAYOUT_ETH_RPC_URL` (`_2` optional), `AUTO_PAYOUT_ETH_ADDRESS` | its own Ethereum mainnet node(s), the pinned USDT wallet (`AUTO_PAYOUT_USDT_CONTRACT` stays empty on mainnet) |
| `AUTO_PAYOUT_BTC_API_URL`, `AUTO_PAYOUT_BTC_API_URL_2`, `AUTO_PAYOUT_BTC_ADDRESS` | two different Esplora APIs (for example mempool.space and blockstream.info), the pinned Bitcoin wallet |

The website's withdrawal form, the BTC price, the sanctions list and the network-fee booking use public sources (Coinbase, Kraken, OFAC) and need no variable. The reserve check (`lib/holdings.js`) also reads the two mainnet payout wallets when `ETH_RPC_URL` and `BTC_API_URL` / `BTC_API_URL_2` are set.

## 11. Funding the payout wallets

1. **Make the keys.** Each wallet is a KMS key made by the owner in AWS. The website and the signer only ever learn the public address.
2. **Top up by hand.** The owner sends funds from TokenBlox's main holdings (cold storage, never connected to the servers). Nothing in TokenBlox can ever pull money from there. How much each wallet holds is the owner's decision; nothing in the code requires an amount.
3. The USDT wallet also needs a little ETH for gas.
4. **Shortage:** a wallet without enough funds makes payouts wait (the owner is told); it never sends a partial amount. Admin → Finance shows both balances.
5. **Bitcoin housekeeping:** combine many small coins now and then; one transaction to itself is enough.
6. **Record keeping:** record each top-up with its transaction id. Before real use, the two wallets join the reserve check (`lib/holdings.js`). Test-network coins are never counted.

**The float is the worst-case loss.** If the protections in sections 2–6 all failed, an attacker could take at most what the two payout wallets hold. Keeping only what the next days' payouts need in them is the main limit on that loss.

## 12. Tests

All of them use fake coins on local chains; nothing leaves the machine.

| Suite | Checks | What |
|---|---|---|
| `privatefrontier-signer` `test/unit.js` | 44 | Test vectors and rules: BIP-143, BIP-173/350, AWS SigV4 vectors, EIP-1559 round trip, low-S folding, config refusals (mainnet), the policy rules |
| `test/api.js` | 55 | The real signer process against the strict chain stand-in. Covers: authentication, replay, signed answers, a new address and a $100 payout signed at once, retries and concurrency, conflicts, one-per-chain, sanctions (listed, stale), a wrong Bitcoin amount, KMS stand-in, fee bump, cancellation, stop/start, an anomaly that only `SIGNER_ACK_ANOMALY` clears, funds, fees, crashes after the slot and after signing, a second copy refused, secrets absent from files |
| `test/nodes.js` (optional) | 60 | **Bitcoin Core 27.1 regtest** accepts payouts to P2WPKH, Taproot, P2PKH and P2SH, the RBF bump and the cancellation, plus crash recovery. **ganache (EVM)** runs the compiled test token: payout, bump replacing it, on-chain revert, cancellation, key used outside (signer stops). The website's own verifiers agree on both chains. |
| `privatefrontier-v2` `npm run test:autopayout` | 84 | The website end to end with the real signer process (sections A–I in the file): approved → sent, the existing review deciding, holds, closed countries, sanctions, changed addresses, never twice, STOP/ON, anomaly acknowledgement, cancellation, revert, Bitcoin, what each side sees |

## 13. Operating costs (estimates; confirm before budgeting)

| Item | Cost |
|---|---|
| AWS KMS, 2 keys | about $1 per key per month, plus about $0.15 per 10,000 signing requests: about **$2 a month** at this volume (no free tier for asymmetric keys) |
| Signer service on Railway | a small always-on Node service with a 1 GB volume: a few dollars a month |
| Ethereum / Bitcoin APIs | free tiers (Alchemy or Infura; mempool.space and blockstream.info) are enough at low volume; paid plans from about $50 a month if limits are hit |
| Network fees (paid by TokenBlox) | **USDT:** about 45,000–65,000 gas per transfer, roughly $0.10–$5 depending on gas price. **Bitcoin:** about 140 vB per payout, roughly $0.30–$5 depending on the fee rate. Covered by the $2 + 5% withdrawal fee in most cases; a loss on one payout alerts the owner (existing rule). |
| Test networks | free (faucets) |

## 14. Risks that remain

- **Website compromise.** Without limits of its own in the signer, an attacker in full control of the website (and its `SIGNER_API_SECRET`) could ask the signer to pay any address that is valid and not sanctioned, one payout per chain at a time, until the payout wallets are empty. The signer still never signs a wrong amount for a request, never pays the same withdrawal twice, and stops on anything it did not sign. Mitigations: the private network (the signer has no public address), the small float, every payout in the audit log and on chain, and STOP. An optional signer-side ceiling per payout or per day would cap this further; it is not built, because it would be a new business rule (owner decision).
- **Signer compromise.** The service and its AWS credentials could sign anything within the wallet balance. Mitigations: KMS keys (not stealable, every use logged), a small float, a private network, and the owner's alerts.
- **Chain data.** A malicious or broken node can only delay payouts. Confirmations are required on the website's nodes, and the signer also uses its own.
- **Operational.** Ethereum fee spikes, Bitcoin coin fragmentation, and USDT freezing an address (the payout reverts and is returned). The sanctions list download can fail; payouts then wait rather than continue.
- **Throughput.** One payout per chain at a time, by design: about 3 minutes per USDT payout and 30 minutes per Bitcoin payout.
- **Legal.** The withdrawal terms say withdrawals are sent manually or automatically once approved, and that TokenBlox pays the network fee (version `2026-10-16.2`; players accept it again at their next withdrawal). A lawyer's review of automatic sending and sanctions screening is recommended.
- **Bitcoin coin count.** mempool.space refuses to list an address with more than 500 coins; combine small coins in the payout wallet now and then.

## 15. Going live (owner)

1. AWS: two KMS keys of spec `ECC_SECG_P256K1`, usage `SIGN_VERIFY` (one for USDT, one for Bitcoin), and an IAM user allowed only `kms:Sign` and `kms:GetPublicKey` on those two key ARNs.
2. Railway: a new service from this repository with root directory `privatefrontier-signer`, **no public domain**, a volume mounted at `/data`, and the signer variables of section 10 (set in Railway, never in chat or GitHub). Run `node scripts/wallet-addresses.js` once in that service's shell and set the printed addresses as `SIGNER_ETH_ADDRESS` / `SIGNER_BTC_ADDRESS` (signer) and `AUTO_PAYOUT_ETH_ADDRESS` / `AUTO_PAYOUT_BTC_ADDRESS` (website).
3. Website variables of section 10.
4. Fund the two wallets from TokenBlox's main holdings (USDT plus a little ETH for network fees; Bitcoin). The amount is the owner's choice.
5. Real money on (Admin → Finance launch checklist), then Admin → Finance → Automatic payouts → **Turn on**.
