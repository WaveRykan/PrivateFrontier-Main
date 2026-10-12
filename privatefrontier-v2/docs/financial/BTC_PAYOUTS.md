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
   - Switching between USDT and Bitcoin is a change of payout method, so the usual 72-hour pause applies.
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

A Bitcoin transaction cannot be shown never to have existed: it may be held privately, stuck, or broadcast later. So "Not sent" refunds the player only with **proof that nothing can still be paid**:

- Every coin the payout wallet held at the first check, plus every input of every recorded attempt, is spent by a transaction with at least 3 confirmations on both APIs.
- No payout-wallet transaction paid the player's address since the request. One seen anywhere, even unconfirmed, stops the refund for good.
- The proof is the same in two checks at least 5 minutes apart, and at least 30 minutes after the request.

In practice: **send everything in the payout wallet to the payout wallet's own address**, or have an empty wallet. Then wait for 3 confirmations. Without that proof the money stays held; there is no owner release.

For 30 days after a refund, the payout check watches for Bitcoin from the payout wallet reaching the player. If it finds any, the player gets a payment hold (no withdrawals) and you are alerted.

**Phantom and replacements.** As far as I know, Phantom does not offer "speed up" (RBF) or "cancel" for Bitcoin transactions. A stuck payout will either confirm, or be dropped by the network after about two weeks. Until then it stays "checking"; refunding it would risk paying twice. Importing the wallet's key into another wallet to replace a transaction is your decision, and it exposes the key to that software.

## Security considerations

- **No automatic sending.** TokenBlox has no wallet key and calls no send API. Every payout is your signed transaction.
- **No refund on silence.** Missing or slow never refunds. A refund needs on-chain proof that the coins are gone. The residual risk is the same as for USDT: anyone holding the payout wallet's key can sign another payment after the sweep. The 30-day watch detects it, but cannot prevent it.

  Keep only the float you need in the payout wallet. Use Phantom only for payouts. Never pay two withdrawals in one transaction.
- **Independent sources.** Two Bitcoin APIs and two or more price sources must agree. Any failure holds the payout; nothing falls back to a single source.
- **Price integrity.** The price on the player's form is signed with a server key (`security.derivedKey`), tied to the player and valid 10 minutes. A changed or old price is refused, and the server recalculates the BTC amount itself.
- **Network calls.** Only the payout job reads Bitcoin and the price, in the background. Requests never wait on the network, and Bitcoin API addresses are kept out of logs.
- **Unchanged.** Limits, the $2 + 5% fee, holds, reserves, country rules, owner two-step codes and audit logs are the same as for USDT. Every step is audited (`withdrawal_btc_*`) and raises a security event.
