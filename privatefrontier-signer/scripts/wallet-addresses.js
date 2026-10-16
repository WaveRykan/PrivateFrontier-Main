'use strict';
// Prints the payout wallets' public addresses from the AWS KMS keys (read only: GetPublicKey, never
// Sign). Run it once after creating the two keys, in the signer's environment (AWS_REGION,
// AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY, SIGNER_KMS_ETH_KEY_ID, SIGNER_KMS_BTC_KEY_ID), then set
// SIGNER_ETH_ADDRESS / SIGNER_BTC_ADDRESS on the signer and AUTO_PAYOUT_ETH_ADDRESS /
// AUTO_PAYOUT_BTC_ADDRESS on the website to the addresses it prints.
//
//   SIGNER_NETWORK=mainnet node scripts/wallet-addresses.js
const { NETWORKS } = require('../src/config');
const { AwsKmsKeys } = require('../src/keys');
const eth = require('../src/eth');
const btc = require('../src/btc');

(async () => {
  const network = NETWORKS[String(process.env.SIGNER_NETWORK || 'mainnet').trim()];
  if (!network) throw new Error('SIGNER_NETWORK must be "mainnet", "testnet" or "regtest".');
  const kms = new AwsKmsKeys({ kms: { region: String(process.env.AWS_REGION || '').trim(), ethKeyId: String(process.env.SIGNER_KMS_ETH_KEY_ID || '').trim(), btcKeyId: String(process.env.SIGNER_KMS_BTC_KEY_ID || '').trim(), endpoint: network.name === 'mainnet' ? '' : String(process.env.SIGNER_KMS_ENDPOINT || '').trim() } });
  if (process.env.SIGNER_KMS_ETH_KEY_ID) console.log('USDT (Ethereum) payout wallet: ' + eth.addressOf(await kms.publicKey('eth')));
  if (process.env.SIGNER_KMS_BTC_KEY_ID) console.log('Bitcoin payout wallet:         ' + btc.p2wpkhAddress(await kms.publicKey('btc'), network.btc));
})().catch((e) => { console.error('Could not read the keys: ' + String(e.message || e).replace(/https?:\/\/\S+/g, '[endpoint]')); process.exit(1); });
