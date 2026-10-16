# TokenBlox payout signer

A separate service that holds (through AWS KMS) the keys of TokenBlox's two automatic payout
wallets: USDT on Ethereum, and Bitcoin. The website decides which withdrawals are paid, with
TokenBlox's existing withdrawal rules; the signer adds only technical and legal protections
(authenticated requests, one nonce or coin set per withdrawal, the exact amount, sanctions, fee
caps). It never broadcasts and never decides that a payout is paid.

`SIGNER_NETWORK=mainnet` starts only with AWS KMS keys (`SIGNER_KEY_BACKEND=aws-kms`), pinned
wallet addresses (`SIGNER_ETH_ADDRESS`, `SIGNER_BTC_ADDRESS`) and Tether's own USDT contract.
`testnet` and `regtest` are for tests (the `local-test` keys work only there).

The design, the rules and the setup are in `privatefrontier-v2/docs/financial/AUTO_PAYOUTS.md`.

    npm ci
    npm test                      # unit checks (published test vectors) + the HTTP API on a local chain stand-in
    BITCOIND=... GANACHE=... npm run test:nodes   # optional: real Bitcoin Core regtest and an EVM
    node scripts/wallet-addresses.js              # prints the payout wallets' addresses from the KMS keys (read only)

On Railway: its own service with root directory `privatefrontier-signer` (`railway.json`: one
replica, `node src/server.js`), no public domain, a volume for `SIGNER_DATA_DIR`. It listens on the
private network (`::`) by default there; the website reaches it at
`http://<service>.railway.internal:<SIGNER_PORT>`.

Never put keys or the API secret in this repository, in chat or in logs.
`data/` (the signer's records, and the local-test keys) is ignored by git.
