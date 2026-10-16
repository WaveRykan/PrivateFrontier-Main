# TokenBlox payout signer (prototype: test networks only)

A separate service that holds (or reaches through AWS KMS) the keys of TokenBlox's two automatic
payout wallets: USDT on Ethereum, and Bitcoin. The website decides which withdrawals are paid, with
TokenBlox's existing withdrawal rules; the signer adds only technical and legal protections
(authenticated requests, one nonce or coin set per withdrawal, the exact amount, sanctions, fee
caps). It never broadcasts and never decides that a payout is paid. Mainnet is refused by this build.

The design, the rules and the setup are in `privatefrontier-v2/docs/financial/AUTO_PAYOUTS.md`.

    npm ci
    npm test                      # unit checks (published test vectors) + the HTTP API on a local chain stand-in
    BITCOIND=... GANACHE=... npm run test:nodes   # optional: real Bitcoin Core regtest and an EVM

Never put keys or the API secret in this repository, in chat or in logs.
`data/` (the signer's records, and the local-test keys) is ignored by git.
