'use strict';
// Configuration of the TokenBlox payout signing service, read once from the environment.
//
// SIGNER_NETWORK is "mainnet" (real payouts: Bitcoin and USDT on Ethereum), "testnet" (Bitcoin
// testnet / Ethereum Sepolia) or "regtest" (a local test chain). Mainnet is accepted only with the
// protections real money needs, and refuses to start otherwise:
//   - the keys are AWS KMS keys (non-exportable); the local-test keys and a KMS stand-in are refused;
//   - each configured wallet is pinned (SIGNER_ETH_ADDRESS / SIGNER_BTC_ADDRESS must match the key);
//   - USDT is Tether's own contract on Ethereum (chain 1), nothing else;
//   - no test hook (price stand-in, test clock, crash points) is read.
//
// Business rules (limits, reviews, approvals) are TokenBlox's existing withdrawal rules on the
// website (owner decision, October 2026); the signer only adds technical and legal protections.

// Tether USD on Ethereum mainnet.
const USDT_MAINNET = '0xdac17f958d2ee523a2206206994597c13d831ec7';
const NETWORKS = {
  // Bitcoin mainnet (bc1…, 1…, 3…) and Ethereum mainnet.
  mainnet: { name: 'mainnet', btc: { hrp: 'bc', p2pkh: 0x00, p2sh: 0x05, minTip: 1 }, eth: { chainId: 1n, label: 'Ethereum mainnet' } },
  // Bitcoin testnet (tb1…, m/n…, 2…) and Ethereum Sepolia.
  testnet: { name: 'testnet', btc: { hrp: 'tb', p2pkh: 0x6f, p2sh: 0xc4, minTip: 1 }, eth: { chainId: 11155111n, label: 'Sepolia' } },
  // A local test chain (bitcoind -regtest, a local Ethereum node).
  regtest: { name: 'regtest', btc: { hrp: 'bcrt', p2pkh: 0x6f, p2sh: 0xc4, minTip: 0 }, eth: { chainId: null, label: 'local' } }
};

const MIN_CONF = { eth: 12, btc: 3 };

class ConfigError extends Error {}
const env = (k, d = '') => String(process.env[k] ?? d).trim();
const num = (k, d) => { const v = env(k); if (!v) return d; const n = Number(v); if (!Number.isFinite(n)) throw new ConfigError(k + ' must be a number.'); return n; };
// http(s) URL; plain http only for a local address (tests and local nodes).
function urlOk(u) { return /^https:\/\/\S+$/i.test(u) || /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/\S*)?$/i.test(u); }

function load() {
  const networkName = env('SIGNER_NETWORK');
  const network = NETWORKS[networkName];
  if (!network) throw new ConfigError('SIGNER_NETWORK must be "mainnet", "testnet" or "regtest".');
  const main = network.name === 'mainnet';
  const secret = env('SIGNER_API_SECRET');
  if (secret.length < 32) throw new ConfigError('SIGNER_API_SECRET must be at least 32 characters.');
  const backend = env('SIGNER_KEY_BACKEND');
  if (!['aws-kms', 'local-test'].includes(backend)) throw new ConfigError('SIGNER_KEY_BACKEND must be "aws-kms" or "local-test".');
  if (main && backend !== 'aws-kms') throw new ConfigError('Mainnet needs SIGNER_KEY_BACKEND=aws-kms: real payout keys must be non-exportable managed keys.');
  if (main && env('SIGNER_KMS_ENDPOINT')) throw new ConfigError('SIGNER_KMS_ENDPOINT is for tests only and must not be set on mainnet.');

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
    const contract = (env('SIGNER_USDT_CONTRACT') || (main ? USDT_MAINNET : '')).toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(contract)) throw new ConfigError('SIGNER_USDT_CONTRACT must be the USDT token contract address.');
    if (main && contract !== USDT_MAINNET) throw new ConfigError('On mainnet SIGNER_USDT_CONTRACT must be Tether\'s USDT contract (' + USDT_MAINNET + ') or left empty.');
    if (!main && contract === USDT_MAINNET) throw new ConfigError('SIGNER_USDT_CONTRACT is the mainnet USDT contract; a test network uses a test token.');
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
  // Real wallets are pinned: the signer refuses to start when a key is not the expected wallet.
  if (main && chains.eth && !/^0x[0-9a-f]{40}$/.test(chains.eth.expectedAddress)) throw new ConfigError('On mainnet SIGNER_ETH_ADDRESS must be the USDT payout wallet\'s address (the KMS key\'s address).');
  if (main && chains.btc && !/^bc1q[02-9ac-hj-np-z]{38}$/.test(chains.btc.expectedAddress)) throw new ConfigError('On mainnet SIGNER_BTC_ADDRESS must be the Bitcoin payout wallet\'s bc1q… address (the KMS key\'s address).');

  const priceSources = env('SIGNER_PRICE_SOURCES', 'coinbase,kraken').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);
  if (new Set(priceSources).size < 2) throw new ConfigError('SIGNER_PRICE_SOURCES must name at least two price sources.');

  const port = num('SIGNER_PORT', 8790);
  // Railway's private network reaches a service over IPv6 (and IPv4 on newer environments): there
  // the default is every address ("::"). The service must still have no public domain.
  const onRailway = Boolean(process.env.RAILWAY_ENVIRONMENT_NAME || process.env.RAILWAY_PRIVATE_DOMAIN);
  const sanctionsUrl = env('SIGNER_SANCTIONS_URL', 'https://www.treasury.gov/ofac/downloads/sdn.csv');
  if (main && !/^https:\/\//.test(sanctionsUrl)) throw new ConfigError('SIGNER_SANCTIONS_URL must be https on mainnet.');
  return {
    network,
    host: env('SIGNER_HOST', onRailway ? '::' : '127.0.0.1'),
    port,
    secret,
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
    priceSources,
    // Test price stand-in (never read on mainnet).
    priceTestBase: main ? '' : env('SIGNER_PRICE_TEST_BASE').replace(/\/+$/, ''),
    sanctions: {
      url: sanctionsUrl,
      maxAgeMs: Math.min(7 * 86400000, Math.max(3600000, num('SIGNER_SANCTIONS_MAX_AGE_HOURS', 48) * 3600000))
    },
    forcedStop: env('SIGNER_STOPPED') === '1',
    // Regtest only: lets a test move the signer's clock (X-Signer-Test-Now).
    testClock: network.name === 'regtest' && env('SIGNER_TEST_CLOCK') === '1'
  };
}

module.exports = { load, ConfigError, NETWORKS, MIN_CONF, USDT_MAINNET, urlOk };
