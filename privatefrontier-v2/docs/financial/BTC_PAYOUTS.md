# Bitcoin withdrawals (manual BTC payouts)

Owner decision, October 2026. Players can take eligible Real Money winnings in **Bitcoin (BTC,
Bitcoin mainnet)** as well as in **USDT (ERC-20, Ethereum mainnet)**. The owner sends every payout by
hand from the dedicated payout wallet (Phantom). TokenBlox never sends money by itself.

The manual USDT payouts (`docs/financial/PLISIO.md`, "Manual USDT payouts") are unchanged. The USDT
steps refuse Bitcoin withdrawals, and the Bitcoin steps refuse USDT ones.

Code: `lib/btc.js` (addresses, amounts), `lib/btcCheck.js` (settings, price, Bitcoin APIs, checks),
`lib/btcPayout.js` (quote, rate lock, owner steps, payout job).

Tests: `npm run test:btc-payout`.

Nothing here is switched on by deploying the code.

## Railway variables

| Variable | Value | Notes |
|---|---|---|
| `PAYOUTS_MANUAL_BTC` | `1` | Offers Bitcoin as a payout method. Off until set. |
| `BTC_API_URL` | `https://mempool.space/api` | An Esplora-compatible Bitcoin **mainnet** API. |
| `BTC_API_URL_2` | `https://blockstream.info/api` | A second Esplora API from **another provider**. Required: every check must give the same answer on both. If it is invalid, or the same as `BTC_API_URL`, Bitcoin payouts are off. If one API is down, everything waits. |
| `PAYOUT_BTC_FROM_ADDRESSES` | your Phantom Bitcoin address | The payout wallet. Phantom shows one Bitcoin address; if your wallet sends from both a SegWit (`bc1q…`) and a Taproot (`bc1p…`) address, list both, comma-separated (at most 3). Every payout must spend only coins from these addresses. |
| `BTC_MIN_CONFIRMATIONS` | optional, default and minimum `3` | Raise it if you want more confirmations. |
| `BTC_PRICE_SOURCES` | optional, default `coinbase,kraken` | At least two of `coinbase`, `kraken`, `bitstamp`, `mempool`. Each address is fixed in the code. |
| `BTC_PRICE_MAX_SPREAD_PCT` | optional, default `1` (allowed 0.1–3) | The sources must agree within this. |
| `BTC_RATE_LOCK_HOURS` | optional, default `24` (allowed 1–72) | How long the BTC amount the player confirmed is honoured. |

Before Bitcoin withdrawals can be used you also need:
- real money switched on, as for USDT;
- "Withdrawals" allowed for the country in Admin → Countries.

`PAYOUTS_MANUAL_BTC` also counts as a payout method in the launch checklist.

### Why these providers

mempool.space and Blockstream (blockstream.info) both run the open-source Esplora API on their own
Bitcoin nodes. The two are independent of each other and of TokenBlox.

- Public, no keys: the variables hold no secrets.
- You can point either variable at a self-hosted Esplora or mempool instance later.
- Every number that decides a payout must be the same on both, read from the API itself: the transaction, its block, its confirmations, and which coins it spent.

The price comes from public exchange tickers (Coinbase and Kraken by default). They must agree within 1%, and TokenBlox uses their average. A price older than 3 minutes is never used.

## How a Bitcoin withdrawal works

1. **Address.** The player picks "Bitcoin (BTC)" under Payout method and types their address twice.
   - It must be a Bitcoin mainnet address with a valid checksum: `bc1q…`, `bc1p…`, `1…` or `3…`.
   - Testnet, other networks, mixed-case and newer address kinds are refused.
   - The payout wallet itself cannot be used.
   - Switching between USDT and Bitcoin is a change of payout method, so the usual 10-minute pause applies.
2. **Quote.** The withdraw form shows, before the player confirms:
   - the $2 + 5% fee (unchanged);
   - the dollar payout;
   - the BTC amount at the current price;
   - that the Bitcoin network fee is paid by TokenBlox.

   The price comes with the form, signed by the server and valid for 10 minutes. If it has expired, or the BTC figure differs from the server's, nothing is withdrawn and the new figures are shown.
3. **Rate lock.** The BTC amount is stored on the withdrawal and honoured for `BTC_RATE_LOCK_HOURS` (default 24).
   - If you start the payout within that time, you send exactly that amount.
   - If it has run out, the payout check prices it again before showing you anything. The player keeps the same dollars and is told the new BTC amount.
   - Once shown to you, the amount is fixed for that payout.
4. **Payout** (Admin → Finance → Payouts to send (Bitcoin), owner with a two-step code):
   - **Start payout.** The player can no longer cancel. One Bitcoin payout can be open at a time.
   - **Send.** Send exactly the BTC shown, as one transaction from the payout wallet, with no other recipients (change back to your wallet is fine).
   - **Record transaction** with its 64-character id.
5. **Verification** (the payout check, every minute). The payout counts as paid only when **both** APIs show the transaction:
   - spending only payout-wallet coins;
   - paying the player's address exactly the BTC shown;
   - paying nothing else except change to the payout wallet;
   - mined after the request;
   - with at least 3 confirmations in the same block.

   The network fee is read from the transaction and booked as TokenBlox's cost out of the $2 + 5% fee. The journal entry carries the transaction id.

## Uncertain states

| Situation | What happens |
|---|---|
| Still in the mempool, or fewer confirmations | Stays "checking on Bitcoin". |
| Not found by either API | Stays pending. **Never refunded for being missing or slow.** After 6 hours you get one alert: do not send again; wait, or raise the fee by replacing it (RBF) and record the replacement. |
| Seen by only one API, in different blocks, or an API is down | Stays pending, or shows an error. Nothing is decided until both agree. |
| Replaced (RBF) or double-spent | Once another transaction that spent the same coins is confirmed, the recorded one is rejected as "replaced or double-spent". If the replacement paid the player, record it; it is then checked the same way. |
| Wrong amount, coins not from the payout wallet, an extra recipient, or a transaction older than the request | Rejected. You are alerted and nothing is paid. Record the right transaction, or use "Not sent". |

## "Not sent"

A Bitcoin transaction cannot be shown never to have existed: it may be held privately, stuck, or broadcast later. So **"Not sent" is never refunded automatically.** The payout check only gathers evidence. The money stays held (in `payout:in_flight`) until you decide, and only you can return it, through the owner steps below.

### Order of steps

1. Click **Not sent**.
2. Wait until the panel shows "held (wallet coins not yet spent)". That is the first check, which takes the snapshot.
3. Then send everything in the payout wallet to the wallet's own address, and wait for 3 confirmations.

A sweep made *before* the first check is part of the snapshot, and its output would have to be spent again.

### The evidence

All of these must hold, on both APIs, in two checks at least 5 minutes apart, and at least 30 minutes after the request. Then the payout shows **"not sent: held, waiting for your decision"** and you are alerted once:

1. **Coins.** Every coin in the snapshot is spent by a transaction with at least 3 confirmations. The snapshot holds:
   - every coin of the listed payout addresses at the first check, unconfirmed ones included;
   - every coin of a payout wallet transaction that was still unconfirmed or shallow then;
   - every input of every transaction ever recorded for this payout, rejected ones included.

   A coin that arrives after the first check cannot be part of a transaction signed before it, so it is not required.
2. **Recorded transactions.** No recorded transaction that pays the player is still on Bitcoin, confirmed or waiting. A transaction rejected because its coins came from an address that is not listed (for example Phantom's second address) still pays the player if it is mined. A recorded transaction that was never read from Bitcoin makes the proof impossible.
3. **The payout wallet.** No payout wallet transaction paid the player's address after the request.
4. **The player's address.** It received no payment of exactly this payout's amount (the locked amount or the repriced one) from **any** address after the request. That would cover a payout sent from an address that is not listed.
5. **Nothing unexplained.** No payout wallet transaction after the request sent coins to an address that is neither listed nor a recorded payout. Change to an unlisted address, or a payment nobody recorded, moves coins out of sight. The proof is then impossible and the refund stops for good, with an alert.

Each of 2–5, once found, stops the refund for good, even if the transaction later disappears (the payout shows "stopped" and cannot be returned). Missing or slow data from either API (including rate limits, HTTP 429) means "wait", never "not sent". The checks keep running while the payout waits for you.

### Your decision (owner only)

Before deciding, check yourself:
- the payout wallet's **full** history in Phantom: every Bitcoin address and every account, not only the listed ones;
- the player's address on a block explorer (mempool.space), for any payment since the request;
- whether you or anyone else with the wallet key signed a transaction for this payout anywhere (another device, another wallet app).

Then:
- **If the payout did go out:** record its transaction id. It is checked on Bitcoin and marked paid as usual.
- **If nothing went out:** in Admin → Finance → Payouts to send (Bitcoin), use **Return money to player**. It works only when all of these hold, all checked on the server:
  1. you are the owner, with a fresh two-step code;
  2. the payout is in "waiting for your decision", no transaction is recorded for it, and nothing stopped it;
  3. at least **24 hours** have passed since "Not sent" (`REVIEW_MIN_MS`), so that a payout broadcast late still shows up first;
  4. the latest check showing the evidence is at most **15 minutes** old (`REVIEW_FRESH_MS`), and no check has failed since. A failed Bitcoin read withdraws the evidence at once, however recent the last successful check was, and nothing can be returned until a new check succeeds;
  5. the evidence is the one shown on the page you submitted from. If Bitcoin changed meanwhile, you must reload and look again;
  6. you type the sentence exactly: `No Bitcoin was sent for <withdrawal id>`;
  7. you write what you checked (at least 20 characters).
- **If you are not sure:** do nothing. The money stays held, and other Bitcoin payouts wait (one at a time).

The return is booked once (journal key `wdr:<id>:failed`). A second click is refused, and so is any later attempt, because the withdrawal is no longer open. The decision is stored on the withdrawal (`notSent.decision`: who, when, the reason, the evidence and the check it relied on), audited as `withdrawal_btc_not_sent_refunded`, and raises a security event. The 30-day watch below then starts.

Payouts that are "held (wallet coins not yet spent)", "held (cannot be proven)" or "stopped" have no return button, by design. Resolve them by recording the real transaction, or by completing the evidence (sweep the payout wallet, or list an address the wallet really uses in `PAYOUT_BTC_FROM_ADDRESSES` and click "Update Not sent" so the checks run again).

### What is not covered

- **Unknown addresses that pay a different amount.** A payout sent from a wallet address that is not listed, for a different amount than shown, and never recorded, is not detected by the checks. Your own check of the wallet's full history before returning the money is the safeguard. List every address the payout wallet uses, and send exactly the amount shown.
- **Later signing.** Anyone holding the wallet key can sign a new payment after the refund. Nothing can prevent that.
- **Your judgement.** Returning the money is your decision. If a payout did go out and was missed, the player is paid twice; the watch below may detect it afterwards, but cannot recover it.

## The 30-day watch is detection, not protection

For 30 days after a refund, the payout check looks for Bitcoin reaching the player:
- from the payout wallet;
- for exactly this payout's amount, from anywhere.

If it finds any, the player gets a payment hold (no withdrawals) and you are alerted. It only **detects** some double payments after they happened. It does not prevent or recover a loss, and it sees nothing after 30 days or from unlisted addresses for other amounts. The protection is the evidence above together with your own check before returning the money.

## Phantom

- **Two addresses.** Phantom keeps a **Native SegWit** (`bc1q…`, the default) and a **Taproot** (`bc1p…`) Bitcoin address, each with its own coins. If Taproot is switched on in Phantom (Settings → Preferences → Preferred Bitcoin Address), list **both** in `PAYOUT_BTC_FROM_ADDRESSES`. A payout sent from an unlisted address is rejected (and noted as paying the player), and blocks "Not sent".
- **Change and RBF.** We found no Phantom documentation on where it sends change, or whether it can speed up (RBF) or cancel a Bitcoin transaction. TokenBlox assumes neither:
  - Change to a listed address is fine. Change anywhere else blocks "Not sent".
  - A stuck transaction stays "checking" until it confirms, or until a conflicting transaction is confirmed.
- **Dry run before switching on.** Run this, read-only, with your real Phantom address(es). It reads both APIs and changes nothing:

  ```
  node scripts/btc-dryrun.js <your bc1q address>[,<your bc1p address>]
  ```

  It shows:
  - the address type, its coins and whether both APIs agree;
  - for each recent send, whether change went back to the same address and whether RBF was signalled;
  - which transactions would block a "Not sent".

  After your first real payout, run it again with `--tx <txid> --to <player address> --sats <amount>` to see exactly what the payout check concludes.
- **Checked against real data.** The checks were run against a real mainnet transaction from a single-address wallet, read from both providers:
  - three inputs;
  - change back to the same address;
  - a zero-value OP_RETURN output, which the earlier version wrongly counted as an extra recipient.

  That transaction is kept as test data (`scripts/fixtures/btc`). Importing the wallet's key into another wallet to replace a transaction is your decision, and it exposes the key to that software.

## Security considerations

- **No automatic sending.** TokenBlox has no wallet key and calls no send API. Every payout is your signed transaction.
- **No automatic refund.** Missing or slow never refunds, and neither does complete on-chain evidence: only the owner returns a "not sent" payout, with the safeguards above (fresh two-step code, 24 hours, fresh evidence that matches the page, the exact sentence, a reason, booked once). Anyone holding the payout wallet's key can still sign another payment after the refund. The 30-day watch may detect it afterwards; it does not prevent it.

  Keep only the float you need in the payout wallet. Use Phantom only for payouts. Never pay two withdrawals in one transaction.
- **Independent sources.** Two Bitcoin APIs and two or more price sources must agree. Any failure holds the payout; nothing falls back to a single source.
- **Price integrity.** The price on the player's form is signed with a server key (`security.derivedKey`), tied to the player and valid 10 minutes. A changed or old price is refused, and the server recalculates the BTC amount itself.
- **Network calls.** Only the payout job reads Bitcoin and the price, in the background. Requests never wait on the network, and Bitcoin API addresses are kept out of logs.
- **Unchanged.** Limits, the $2 + 5% fee, holds, reserves, country rules, owner two-step codes and audit logs are the same as for USDT. Every step is audited (`withdrawal_btc_*`) and raises a security event.
