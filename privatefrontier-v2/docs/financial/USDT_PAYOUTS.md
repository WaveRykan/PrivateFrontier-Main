# Manual USDT payouts (owner decision, October 2026)

(Moved from the Plisio guide when Plisio was removed; the rules are unchanged. Crypto payments in:
`NOWPAYMENTS.md`. Bitcoin payouts: `BTC_PAYOUTS.md`.)

Withdrawals are paid by the owner, by hand, in USDT on Ethereum (ERC-20), from the payout wallet
(`PAYOUT_FROM_ADDRESS`). Nothing is sent automatically and no payment provider's payout API is ever called.
**A transaction hash is not proof of payment** (it can belong to a failed transaction, another
token, another address or another amount), so a payout is marked paid only after the transaction
itself is checked on Ethereum. There is no checklist or manual way to mark one paid.

Manual payouts are on only with all three of `PAYOUTS_MANUAL_USDT=1`, `ETH_RPC_URL` (https,
Ethereum mainnet) and `PAYOUT_FROM_ADDRESS`. Without the last two the payout method does not count
for the launch checklist, and nothing can be started, marked paid or refunded.

- **The player's address:** Wallet → Real Money → payout address, typed twice. It must be an
  Ethereum address (0x + 40 hex); a mixed-case address must pass its EIP-55 checksum (a typo is
  refused). Withdrawals pause for 10 minutes after the address is changed (a first address can be
  used at once).
- **The request:** the existing withdrawal rules apply (minimum, limits, holds, risk review,
  payment holds, country rules, terms; no waiting time for new accounts). The money is reserved at once.
  The player sees the fee ($2 + 5%) and the USDT amount they receive before confirming.
- **Payouts to send** (Admin → Finance, owner + two-step code):
  1. **Start payout:** the withdrawal becomes "being sent"; the player can no longer cancel it.
     The address is the one the player saved; if they changed it since the request, it cannot be
     started (reject it instead: the money goes back to the player). **Only one manual payout can
     be open at a time**: the payout wallet's nonces must belong to one payout. A second one can
     start once the first is paid on Ethereum or refunded with a proven cancellation.
  2. **Wait for "Send now".** The row shows "preparing: do not send yet" until the payout check
     (every minute) has read the payout wallet's nonce from every configured node, all nodes agree
     and nothing is waiting to be mined, and has stored it with the withdrawal. Only then does the
     row show what to send: **exactly** the USDT amount (the payout after the fee) on **Ethereum
     (ERC-20)** to the address shown, **from the payout wallet, with the nonce shown**. Do not
     send anything before.
  3. **Record the transaction:** the transaction hash (0x + 64 hex, used once), the USDT amount
     sent (must equal the payout), the network fee you paid in dollars and, optionally, the
     transaction's nonce (your wallet shows it). Every recorded transaction is kept as a payout
     attempt with its nonce (read from Ethereum; a nonce you typed must match). The payout stays "being
     sent" while the payout job (every minute) reads the transaction from Ethereum
     (`lib/usdtCheck.js`). It is marked paid only when all of these hold:
     - the node is Ethereum mainnet;
     - the transaction succeeded;
     - Tether's USDT contract (`0xdAC17F958D2ee523a2206206994597C13D831ec7`) moved **exactly** the
       payout to the player's address;
     - every such transfer came from `PAYOUT_FROM_ADDRESS`;
     - it was mined after the withdrawal request;
     - it has at least 12 confirmations (`ETH_MIN_CONFIRMATIONS` can only ask for more).

     A transaction that is not found or not confirmed yet waits. One that breaks a rule is
     rejected: nothing is paid, you are alerted, and you record the right transaction or "Not
     sent". A node on another chain is a setup error and never verifies.

     The journal entry that moves the money out (payout:in_flight → provider:payouts:settled;
     TokenBlox's fee is revenue and the network fee is an expense) carries the transaction hash and
     `verified_onchain`. The player sees "paid" with an Etherscan link.
     If you speed up or cancel a transaction in your wallet, it gets a new hash with the same
     nonce. Once another transaction with that nonce is final (12 confirmations), the recorded one
     can never be mined: its claim is rejected as "replaced or dropped". Record the replacement if
     it paid the player. A transaction that is merely delayed (fee too low) keeps waiting for as
     long as its nonce is still free; it is never rejected for being slow.
  - **Not sent:** an Ethereum node can never prove that a transaction was *not* broadcast: it can
    sit in another node's mempool, be sent privately, or be mined hours later. So "not found" is
    never a reason to refund, however long it lasts. What the chain does prove is nonce use: once a
    transaction from the payout wallet with nonce *n* is final, no other transaction from that wallet
    with nonce *n* or lower can ever be mined. The refund is therefore tied to a **cancellation**:
    1. Press **Not sent** with the reason. The money stays held ("held: no proven cancellation").
    2. After the next payout check, the row shows the nonce the cancellation needs: the highest of
       the nonce stored before sending, every recorded attempt's nonce, and every nonce the nodes
       saw waiting in the mempool at the first check.
    3. Send **0 ETH from the payout wallet to the payout wallet itself**, with no data, with that
       nonce (or higher), *after* pressing Not sent, and enter its hash in **Update "Not sent"**.
    4. The payout job refunds the player's available Real Money only when, on **every** configured
       node (`ETH_RPC_URL`, and `ETH_RPC_URL_2` when set):
       - the cancellation follows the procedure exactly: sent from the payout wallet **to the
         payout wallet**, **0 ETH**, **no data**, **succeeded**, mined after the "not sent"
         request, the required nonce or higher, and 12 confirmations;
       - the payout wallet has no transaction waiting to be mined;
       - since the withdrawal request, no USDT went to the player's address from the payout wallet,
         and no transfer of exactly the payout amount came from any wallet;
       - the node is Ethereum mainnet and in sync (newest block less than 3 minutes old);
       - the nodes agree on the cancellation's block;
       - the same proof holds on two checks at least 5 minutes apart, and 30 minutes have passed
         since the request.

    If USDT did go out (on any node), the refund is **stopped** (you are alerted with the
    transaction) and stays stopped even if a node later stops showing it: record that transaction
    instead. Pressing Not sent again starts the checks over, and the transfer stops it again. A cancellation from another wallet, mined before
    the request, sent to another address, moving ETH, carrying data, failed, with a nonce that is
    too low, or unknown to a node, proves nothing: the money stays held. While a recorded transaction is being checked, "Not sent" is refused. Recording a
    transaction withdraws a "not sent" request that was not refunded yet. A refund happens once.
  - **No release without proof.** If no cancellation can be proven (for example the wallet's key
    is lost), the money stays held. There is no button that returns it without proof: a payout
    signed earlier could still be mined, and the player would be paid twice.
  - **After a refund** the payout check keeps watching the player's address for 30 days. If USDT
    from the payout wallet still reaches it (a transaction that was not recorded, for example one
    signed with a higher nonce than the cancellation), every owner is alerted, it is audited, and
    the player gets a payment hold (no withdrawals) until you review it. Transactions recorded for
    any payout do not count.
  - **What a cancellation cannot cover.** It proves only that no transaction with its nonce *or
    lower* can be mined. A payout signed with a *higher* nonce (prepared in advance, or signed on
    another device that holds the key, and broadcast privately) could still be mined later; the
    30-day watch detects it but cannot prevent it. Keep it impossible in practice:
    - one payout wallet, used only for payouts, with its key on one hardware wallet;
    - send only after the row shows the nonce, one payout at a time, and never set nonces by hand
      except for a cancellation;
    - keep only the USDT needed for the payout being sent in the payout wallet (fund it just in
      time from another wallet): a transfer signed earlier then fails for lack of USDT.
- Every step is audited and raises a security event (started, claimed, claim replaced, claim
  rejected, prepared, verified, not sent requested, not sent updated, not sent stopped, not sent
  refunded, late transfer after a refund). Pay only from the
  payout wallet (`PAYOUT_FROM_ADDRESS`): a payout from another wallet (for example the wallet
  NOWPayments forwards purchases to, unless it is the same address) is never verified.
