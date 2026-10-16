'use strict';
// Configuration of the TokenBlox payout signing service, read once from the environment.
//
// PROTOTYPE: TEST NETWORKS ONLY. SIGNER_NETWORK must be "testnet" (Bitcoin testnet / Ethereum
// Sepolia) or "regtest" (a local test chain). Mainnet is refused by this build on purpose: turning
// real payouts on needs a reviewed code change and the owner's separate approval.
//
// The limits below are the owner's testing-phase limits (October 2026). The environment can only
// make them stricter, never looser: a value above the ceiling is refused at start-up.

const NETWORKS = {
  // Bitcoin testnet (tb1…, m/n…, 2…) and Ethereum Sepolia.
  testnet: { name: 'testnet', btc: { hrp: 'tb', p2pkh: 0x6f, p2sh: 0xc4, minTip: 1 }, eth: { chainId: 11155111n, label: 'Sepolia' } },
  // A local test chain (bitcoind -regtest, a local Ethereum node).
  regtest: { name: 'regtest', btc: { hrp: 'bcrt', p2pkh: 0x6f, p2sh: 0xc4, minTip: 0 }, eth: { chainId: null, label: 'local' } }
};

// Testing-phase ceilings (owner decision, October 2026). Cents of US dollars.
const CEILING = {
  autoTxCents: 2500,      // sent without the owner's approval code
  maxTxCents: 5000,       // hard limit per payout, even with the owner's approval
  userDayCents: 5000,     // per player, rolling 24 hours
  siteDayCents: 10000,    // all automatic payouts, rolling 24 hours
  walletMaxCents: 25000   // a payout wallet holding more than this is reported (testing phase)
};
const MIN_ADDRESS_AGE_MS = 24 * 3600000;
const MIN_CONF = { eth: 12, btc: 3 };

class ConfigError extends Error {}
const env = (k, d = '') => String(process.env[k] ?? d).trim();
const num = (k, d) => { const v = env(k); if (!v) return d; const n = Number(v); if (!Number.isFinite(n)) throw new ConfigError(k + ' must be a number.'); return n; };
// A limit the environment may lower but never raise.
function lowerOnly(k, ceiling) {
  const v = num(k, ceiling);
  if (!Number.isSafeInteger(v) || v < 0) throw new ConfigError(k + ' must be a whole number of cents.');
  if (v > ceiling) throw new ConfigError(k + ' (' + v + ') is above the testing-phase ceiling of ' + ceiling + ' cents.');
  return v;
}
// http(s) URL; plain http only for a local address (tests and local nodes).
function urlOk(u) { return /^https:\/\/\S+$/i.test(u) || /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/\S*)?$/i.test(u); }

function load() {
  const networkName = env('SIGNER_NETWORK');
  if (networkName === 'mainnet' || networkName === 'main' || networkName === 'bitcoin' || networkName === 'ethereum') throw new ConfigError('Mainnet is refused by this build: the payout signer is a test-network prototype. Real payouts need a reviewed release and the owner\'s approval.');
  const network = NETWORKS[networkName];
  if (!network) throw new ConfigError('SIGNER_NETWORK must be "testnet" or "regtest".');
  const secret = env('SIGNER_API_SECRET');
  if (secret.length < 32) throw new ConfigError('SIGNER_API_SECRET must be at least 32 characters.');
  const totp = env('SIGNER_OWNER_TOTP_SECRET').replace(/[\s=]/g, '').toUpperCase();
  if (!/^[A-Z2-7]{32,}$/.test(totp)) throw new ConfigError('SIGNER_OWNER_TOTP_SECRET must be a base32 secret of at least 32 characters (160 bits; scripts/new-approval-secret.js makes one).');
  const backend = env('SIGNER_KEY_BACKEND');
  if (!['aws-kms', 'local-test'].includes(backend)) throw new ConfigError('SIGNER_KEY_BACKEND must be "aws-kms" or "local-test".');

  const ethRpc = env('SIGNER_ETH_RPC_URL'), btcApi = env('SIGNER_BTC_API_URL').replace(/\/+$/, '');
  const chains = {};
  if (ethRpc) {
    if (!urlOk(ethRpc)) throw new ConfigError('SIGNER_ETH_RPC_URL must be an https URL (or http on this machine).');
    let chainId = network.eth.chainId;
    if (network.name === 'regtest') {
      const c = env('SIGNER_ETH_CHAIN_ID', '31337');
      if (!/^\d{1,12}$/.test(c) || c === '1') throw new ConfigError('SIGNER_ETH_CHAIN_ID must be a local test chain id (never 1).');
      chainId = BigInt(c);
    }
    const contract = env('SIGNER_USDT_CONTRACT').toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(contract)) throw new ConfigError('SIGNER_USDT_CONTRACT must be the test USDT token contract address.');
    if (contract === '0xdac17f958d2ee523a2206206994597c13d831ec7') throw new ConfigError('SIGNER_USDT_CONTRACT is the mainnet USDT contract; this build uses test tokens only.');
    chains.eth = {
      rpcUrl: ethRpc, chainId, contract,
      decimals: 6,
      maxFeeGwei: num('SIGNER_ETH_MAX_FEE_GWEI', 50),
      maxGas: num('SIGNER_ETH_MAX_GAS', 100000),
      minConf: Math.max(MIN_CONF.eth, num('SIGNER_ETH_MIN_CONFIRMATIONS', MIN_CONF.eth)),
      expectedAddress: env('SIGNER_ETH_ADDRESS').toLowerCase()
    };
    if (!(chains.eth.maxFeeGwei > 0 && chains.eth.maxFeeGwei <= 500)) throw new ConfigError('SIGNER_ETH_MAX_FEE_GWEI must be between 0 and 500.');
    if (!(Number.isSafeInteger(chains.eth.maxGas) && chains.eth.maxGas >= 21000 && chains.eth.maxGas <= 200000)) throw new ConfigError('SIGNER_ETH_MAX_GAS must be between 21000 and 200000.');
  }
  if (btcApi) {
    if (!urlOk(btcApi)) throw new ConfigError('SIGNER_BTC_API_URL must be an https Esplora API (or http on this machine).');
    chains.btc = {
      apiUrl: btcApi,
      maxFeeRate: num('SIGNER_BTC_MAX_FEE_RATE', 50),
      maxFeeSats: num('SIGNER_BTC_MAX_FEE_SATS', 20000),
      minConf: Math.max(MIN_CONF.btc, num('SIGNER_BTC_MIN_CONFIRMATIONS', MIN_CONF.btc)),
      priceTolerancePct: num('SIGNER_BTC_PRICE_TOLERANCE_PCT', 5),
      expectedAddress: env('SIGNER_BTC_ADDRESS').toLowerCase()
    };
    if (!(chains.btc.maxFeeRate >= 1 && chains.btc.maxFeeRate <= 500)) throw new ConfigError('SIGNER_BTC_MAX_FEE_RATE must be between 1 and 500 sat/vB.');
    if (!(Number.isSafeInteger(chains.btc.maxFeeSats) && chains.btc.maxFeeSats >= 200 && chains.btc.maxFeeSats <= 200000)) throw new ConfigError('SIGNER_BTC_MAX_FEE_SATS must be between 200 and 200000.');
    if (!(chains.btc.priceTolerancePct >= 0 && chains.btc.priceTolerancePct <= 10)) throw new ConfigError('SIGNER_BTC_PRICE_TOLERANCE_PCT must be between 0 and 10.');
  }
  if (!Object.keys(chains).length) throw new ConfigError('Set SIGNER_ETH_RPC_URL (USDT) and/or SIGNER_BTC_API_URL (Bitcoin).');

  const limits = {
    autoTxCents: lowerOnly('SIGNER_AUTO_TX_CENTS', CEILING.autoTxCents),
    maxTxCents: lowerOnly('SIGNER_MAX_TX_CENTS', CEILING.maxTxCents),
    userDayCents: lowerOnly('SIGNER_USER_DAY_CENTS', CEILING.userDayCents),
    siteDayCents: lowerOnly('SIGNER_SITE_DAY_CENTS', CEILING.siteDayCents),
    walletMaxCents: lowerOnly('SIGNER_WALLET_MAX_CENTS', CEILING.walletMaxCents),
    addressAgeMs: Math.max(MIN_ADDRESS_AGE_MS, num('SIGNER_ADDRESS_AGE_HOURS', 24) * 3600000)
  };
  if (limits.autoTxCents > limits.maxTxCents) throw new ConfigError('SIGNER_AUTO_TX_CENTS cannot be above SIGNER_MAX_TX_CENTS.');

  const priceSources = env('SIGNER_PRICE_SOURCES', 'coinbase,kraken').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
  if (new Set(priceSources).size < 2) throw new ConfigError('SIGNER_PRICE_SOURCES must name at least two price sources.');

  const port = num('SIGNER_PORT', 8790);
  return {
    network,
    host: env('SIGNER_HOST', '127.0.0.1'),
    port,
    secret,
    totpSecret: totp,
    dataDir: env('SIGNER_DATA_DIR', require('path').join(__dirname, '..', 'data')),
    backend,
    kms: backend === 'aws-kms' ? {
      region: env('AWS_REGION'),
      ethKeyId: env('SIGNER_KMS_ETH_KEY_ID'),
      btcKeyId: env('SIGNER_KMS_BTC_KEY_ID'),
      // A local stand-in for tests; never with a real network.
      endpoint: env('SIGNER_KMS_ENDPOINT')
    } : null,
    chains,
    limits,
    priceSources,
    // Test price stand-in (never used on mainnet, which this build refuses anyway).
    priceTestBase: env('SIGNER_PRICE_TEST_BASE').replace(/\/+$/, ''),
    sanctions: {
      url: env('SIGNER_SANCTIONS_URL', 'https://www.treasury.gov/ofac/downloads/sdn.csv'),
      maxAgeMs: Math.min(7 * 86400000, Math.max(3600000, num('SIGNER_SANCTIONS_MAX_AGE_HOURS', 48) * 3600000))
    },
    forcedStop: env('SIGNER_STOPPED') === '1',
    // Regtest only: lets a test move the signer's clock (X-Signer-Test-Now).
    testClock: network.name === 'regtest' && env('SIGNER_TEST_CLOCK') === '1'
  };
}

module.exports = { load, ConfigError, NETWORKS, CEILING, MIN_ADDRESS_AGE_MS, MIN_CONF, urlOk };
