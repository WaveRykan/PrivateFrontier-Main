'use strict';
// TokenBlox payout signing service (PROTOTYPE, TEST NETWORKS ONLY).
//
// A separate service from the website: it holds (or reaches, through AWS KMS) the keys of the two
// automatic payout wallets and signs payout transactions only after its own checks (policy.js). It
// never broadcasts and never decides that a withdrawal is paid; the website does both and checks the
// chain itself. It listens on a private address only (SIGNER_HOST, default 127.0.0.1); on Railway,
// give it no public domain and reach it over the private network.
//
// API (every request HMAC-signed, auth.js; every answer signed back):
//   GET  /v1/health                    network, wallets, limits, stop state, sanctions list
//   GET  /v1/balances                  payout wallet balances (read from the signer's own nodes)
//   POST /v1/addresses                 { userRef, chain, address }: starts the address's 24-hour clock
//   POST /v1/payouts                   { withdrawalId, userRef, chain, to, payoutCents, amountCents,
//                                        sats?, approvalCode? }: signs (or returns the same signed)
//   GET  /v1/payouts/:id               the payout as recorded
//   POST /v1/payouts/:id/sync          reads the outcome from the chain; final once confirmed
//   POST /v1/payouts/:id/bump          same nonce / coins, higher fee
//   POST /v1/payouts/:id/cancel        { approvalCode }: same nonce / coins, pays nobody
//   POST /v1/stop                      { reason }: stops all new signatures at once
//   POST /v1/start                     { approvalCode }: the owner starts it again
// Logs carry ids and decisions only: never keys, secrets, approval codes or endpoint addresses.
const http = require('http');
const { load, ConfigError } = require('./config');
const { Store } = require('./store');
const keysLib = require('./keys');
const { EthChain, BtcChain, scrub } = require('./chain');
const { SanctionsList } = require('./sanctions');
const totp = require('./totp');
const auth = require('./auth');
const { Payouts, Refusal } = require('./payouts');

const VERSION = '0.1.0-testnet';
const STATUS = { bad_request: 400, unauthenticated: 401, stale: 401, replayed: 401, approval_required: 403, approval_invalid: 403, approval_locked: 429, not_found: 404, conflict: 409, busy: 409, limit: 409, refused: 422, stopped: 423, funds: 503, fees: 503, unavailable: 503 };

async function start() {
  const cfg = load();
  const store = new Store(cfg.dataDir);
  // Regtest only: tests restart a killed signer without waiting the full 30 seconds.
  await store.lock({ staleMs: cfg.network.name === 'regtest' && Number(process.env.SIGNER_TEST_LOCK_STALE_MS) > 0 ? Number(process.env.SIGNER_TEST_LOCK_STALE_MS) : undefined });
  const keys = keysLib.open(cfg);
  const chains = { eth: cfg.chains.eth ? new EthChain(cfg.chains.eth) : null, btc: cfg.chains.btc ? new BtcChain(cfg.chains.btc, cfg.network.btc) : null };
  const sanctions = new SanctionsList(cfg);
  const payouts = new Payouts({ cfg, store, keys, chains, sanctions, totp });
  await payouts.init();
  if (cfg.forcedStop) payouts.stop('SIGNER_STOPPED is set', 'environment');
  const refreshSanctions = async () => { try { const n = await sanctions.refresh(); store.log('sanctions_refreshed', { count: n }); } catch (e) { store.log('sanctions_refresh_failed', { reason: scrub(e) }); } };
  await refreshSanctions();
  setInterval(refreshSanctions, 12 * 3600000).unref();
  store.log('started', { version: VERSION, network: cfg.network.name, backend: cfg.backend, wallets: Object.fromEntries(Object.entries(payouts.wallets).map(([k, w]) => [k, w.address])) });

  const cache = new auth.NonceCache();
  let queue = Promise.resolve();
  const serial = (fn) => { const run = queue.then(fn, fn); queue = run.catch(() => {}); return run; };

  const server = http.createServer((req, res) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > 65536) { req.destroy(); return; } chunks.push(c); });
    req.on('end', async () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const url = new URL(req.url, 'http://signer');
      const nonce = String(req.headers['x-signer-nonce'] || '');
      const send = (status, obj) => {
        const text = JSON.stringify(obj);
        res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-signer-response-signature': auth.signResponse(cfg.secret, nonce, text) });
        res.end(text);
      };
      let nowMs = Date.now();
      const bad = auth.verifyRequest(cfg.secret, cache, { method: req.method, path: url.pathname + url.search, headers: req.headers, body, nowMs });
      if (bad) return send(401, { error: bad === 'stale' ? 'stale' : 'unauthenticated' });
      // Regtest only: a test may move the signer's clock forward.
      if (cfg.testClock && req.headers['x-signer-test-now']) { const t = Number(req.headers['x-signer-test-now']); if (Number.isSafeInteger(t)) nowMs = t; }
      let json = {};
      if (body) { try { json = JSON.parse(body); } catch { return send(400, { error: 'bad_request', message: 'not JSON' }); } }
      const route = url.pathname;
      const m = route.match(/^\/v1\/payouts\/(wdr_[0-9a-z]{6,40})(?:\/(sync|bump|cancel))?$/);
      try {
        const out = await serial(async () => {
          payouts.now = () => nowMs;
          if (req.method === 'GET' && route === '/v1/health') return { ok: true, version: VERSION, network: cfg.network.name, backend: cfg.backend, stopped: store.state.stopped || null, wallets: Object.fromEntries(Object.entries(payouts.wallets).map(([k, w]) => [k, w.address])), eth: cfg.chains.eth ? { chainId: cfg.chains.eth.chainId.toString(), contract: cfg.chains.eth.contract, minConf: cfg.chains.eth.minConf } : null, btc: cfg.chains.btc ? { minConf: cfg.chains.btc.minConf } : null, limits: { ...cfg.limits }, sanctions: { problem: sanctions.problem(nowMs) || null, fetchedAt: sanctions.list?.fetchedAt || null }, anomalies: (store.state.anomalies || []).slice(-5) };
          if (req.method === 'GET' && route === '/v1/balances') return payouts.balances();
          if (req.method === 'POST' && route === '/v1/addresses') return payouts.register(json);
          if (req.method === 'POST' && route === '/v1/payouts') return payouts.create(json, json.approvalCode);
          if (m && req.method === 'GET' && !m[2]) return payouts.view(payouts.get(m[1]));
          if (m && req.method === 'POST' && m[2] === 'sync') return payouts.sync(m[1]);
          if (m && req.method === 'POST' && m[2] === 'bump') return payouts.bump(m[1]);
          if (m && req.method === 'POST' && m[2] === 'cancel') return payouts.cancel(m[1], json.approvalCode);
          if (req.method === 'POST' && route === '/v1/stop') return { stopped: payouts.stop(json.reason, 'website') };
          if (req.method === 'POST' && route === '/v1/start') {
            if (cfg.forcedStop) throw new Refusal('stopped', 'SIGNER_STOPPED is set in the environment.');
            payouts.approve(json.approvalCode, nowMs);
            const was = store.state.stopped; store.state.stopped = null; store.save(); store.log('started_again', { was: was?.reason || null });
            return { stopped: null };
          }
          throw new Refusal('not_found', 'no such endpoint');
        });
        send(200, out);
      } catch (e) {
        if (e instanceof Refusal) return send(STATUS[e.code] || 422, { error: e.code, message: e.message, ...(e.reasons ? { reasons: e.reasons } : {}) });
        store.log('error', { route, reason: scrub(e) });
        send(500, { error: 'internal', message: 'The signer could not finish this request; nothing new was sent out.' });
      }
    });
  });
  server.requestTimeout = 60000;
  await new Promise((r) => server.listen(cfg.port, cfg.host, r));
  const close = () => { store.log('stopping'); store.unlock(); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); };
  process.on('SIGTERM', close); process.on('SIGINT', close);
  console.log('[signer] listening on ' + cfg.host + ':' + server.address().port + ' (' + cfg.network.name + ', ' + cfg.backend + ')');
  return { server, payouts, store, cfg };
}

if (require.main === module) start().catch((e) => { console.error('[signer] not started: ' + (e instanceof ConfigError ? e.message : scrub(e))); process.exit(1); });
module.exports = { start, VERSION };
