'use strict';
// Test harness: the chain stand-in (testchain.js), an optional KMS stand-in, and the signer itself
// as a separate process, exactly as it runs in production (node src/server.js), on a throw-away
// data folder. Everything is local and uses fake coins.
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const auth = require('../../src/auth');
const totp = require('../../src/totp');
const sigv4 = require('../../src/sigv4');
const { secp256k1 } = require('@noble/curves/secp256k1');
const tc = require('./testchain');

const SIGNER = path.join(__dirname, '..', '..', 'src', 'server.js');

// Signed request to the signer; checks the answer's signature too.
async function call(base, secret, method, pathname, body = null, { testNow = null, raw = false, headers = {} } = {}) {
  const text = body === null ? '' : JSON.stringify(body);
  const h = { ...auth.signRequest(secret, method, pathname, text), ...headers };
  if (testNow !== null) h['x-signer-test-now'] = String(testNow);
  if (text) h['content-type'] = 'application/json';
  const res = await fetch(base + pathname, { method, headers: h, body: text || undefined });
  const out = await res.text();
  const verified = auth.checkResponse(secret, h['x-signer-nonce'], out, res.headers.get('x-signer-response-signature'));
  let json = null; try { json = JSON.parse(out); } catch {}
  return raw ? { status: res.status, text: out, verified, json } : { status: res.status, json, verified };
}

// Spawns the signer; resolves with { base, port, proc, stop(), log } once it listens (or rejects).
function spawnSigner(env, { allowExit = false } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [SIGNER], { env: { PATH: process.env.PATH, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', done = false;
    const onData = (d) => {
      out += d;
      const m = out.match(/listening on [^:]+:(\d+)/);
      if (m && !done) { done = true; resolve({ proc, port: Number(m[1]), base: 'http://127.0.0.1:' + m[1], output: () => out, stop: () => new Promise((r) => { if (proc.exitCode !== null) return r(); proc.once('exit', r); proc.kill('SIGTERM'); }) }); }
    };
    proc.stdout.on('data', onData); proc.stderr.on('data', onData);
    proc.on('exit', (code) => { if (!done) { done = true; if (allowExit) resolve({ exited: code, output: () => out }); else reject(new Error('signer exited (' + code + '): ' + out.trim().slice(0, 400))); } });
    setTimeout(() => { if (!done) { done = true; proc.kill('SIGKILL'); reject(new Error('signer did not start: ' + out.slice(0, 400))); } }, 15000);
  });
}

// A KMS stand-in: GetPublicKey and Sign (DIGEST, ECDSA_SHA_256) for two random keys, checking each
// request's SigV4 signature with the test credentials. Every other signature it returns has a high S,
// as KMS may, so the signer's folding to low S is exercised.
function kmsStandIn({ accessKeyId, secretAccessKey, region }) {
  const keys = { 'key-eth': secp256k1.utils.randomPrivateKey(), 'key-btc': secp256k1.utils.randomPrivateKey() };
  let count = 0; const calls = [];
  const N = secp256k1.CURVE.n;
  const server = http.createServer((req, res) => {
    const chunks = []; req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString();
      const target = String(req.headers['x-amz-target'] || '');
      calls.push(target);
      const fail = (s, t) => { res.writeHead(s, { 'content-type': 'application/x-amz-json-1.1' }); res.end(JSON.stringify({ __type: t })); };
      // Check SigV4 with the same inputs the client signed.
      const m = String(req.headers.authorization || '').match(/SignedHeaders=([^,]+), Signature=([0-9a-f]{64})/);
      if (!m) return fail(403, 'MissingAuthenticationToken');
      const signedNames = m[1].split(';');
      const hdrs = Object.fromEntries(signedNames.filter((n) => !['host', 'x-amz-date', 'x-amz-security-token'].includes(n)).map((n) => [n, req.headers[n]]));
      const d = req.headers['x-amz-date'];
      const again = sigv4.sign({ method: 'POST', url: 'http://' + req.headers.host + '/', region, service: 'kms', headers: hdrs, body, accessKeyId, secretAccessKey, sessionToken: req.headers['x-amz-security-token'] || '', now: new Date(Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8), +d.slice(9, 11), +d.slice(11, 13), +d.slice(13, 15))) });
      if (again.signature !== m[2]) return fail(403, 'InvalidSignatureException');
      const j = JSON.parse(body), key = keys[j.KeyId];
      if (!key) return fail(400, 'NotFoundException');
      res.writeHead(200, { 'content-type': 'application/x-amz-json-1.1' });
      if (target === 'TrentService.GetPublicKey') {
        const pub = Buffer.from(secp256k1.getPublicKey(key, false));
        const spki = Buffer.concat([Buffer.from('3056301006072a8648ce3d020106052b8104000a034200', 'hex'), pub]);
        return res.end(JSON.stringify({ KeyId: j.KeyId, KeySpec: 'ECC_SECG_P256K1', KeyUsage: 'SIGN_VERIFY', PublicKey: spki.toString('base64'), SigningAlgorithms: ['ECDSA_SHA_256'] }));
      }
      if (target === 'TrentService.Sign') {
        if (j.MessageType !== 'DIGEST' || j.SigningAlgorithm !== 'ECDSA_SHA_256') return fail(400, 'ValidationException');
        const digest = Buffer.from(j.Message, 'base64');
        let sig = secp256k1.sign(digest, key, { lowS: true });
        if (++count % 2 === 0) sig = new secp256k1.Signature(sig.r, N - sig.s); // high S on purpose
        return res.end(JSON.stringify({ KeyId: j.KeyId, Signature: Buffer.from(sig.toDERRawBytes()).toString('base64'), SigningAlgorithm: 'ECDSA_SHA_256' }));
      }
      fail(400, 'UnknownOperationException');
    });
  });
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r({ server, url: 'http://127.0.0.1:' + server.address().port, calls })));
}

// Chain stand-in + signer environment. `over` replaces or adds environment variables.
async function world({ backend = 'local-test', sanctioned = ['0x' + '5a'.repeat(20)], over = {}, chains = ['eth', 'btc'] } = {}) {
  const bitcoin = new tc.Bitcoin({ hrp: 'bcrt' });
  const ethereum = new tc.Ethereum({ chainId: 31337n });
  const net = await tc.serve({ bitcoin, ethereum, sanctionsCsv: tc.sanctionsCsv(sanctioned) });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tbx-signer-'));
  const secret = crypto.randomBytes(24).toString('hex');
  const totpSecret = totp.newSecret();
  const env = {
    SIGNER_NETWORK: 'regtest', SIGNER_PORT: '0', SIGNER_API_SECRET: secret, SIGNER_OWNER_TOTP_SECRET: totpSecret,
    SIGNER_KEY_BACKEND: backend, SIGNER_DATA_DIR: dir, SIGNER_TEST_CLOCK: '1', SIGNER_TEST_LOCK_STALE_MS: '1500',
    SIGNER_SANCTIONS_URL: net.url + '/sanctions.csv', SIGNER_PRICE_TEST_BASE: net.url + '/price',
    ...(chains.includes('eth') ? { SIGNER_ETH_RPC_URL: net.url + '/eth-signer', SIGNER_ETH_CHAIN_ID: '31337', SIGNER_USDT_CONTRACT: ethereum.contract } : {}),
    ...(chains.includes('btc') ? { SIGNER_BTC_API_URL: net.url + '/btc' } : {})
  };
  let kms = null;
  if (backend === 'aws-kms') {
    const creds = { accessKeyId: 'AKIATESTSTANDIN000001', secretAccessKey: crypto.randomBytes(20).toString('base64'), region: 'eu-west-1' };
    kms = await kmsStandIn(creds);
    Object.assign(env, { AWS_REGION: creds.region, AWS_ACCESS_KEY_ID: creds.accessKeyId, AWS_SECRET_ACCESS_KEY: creds.secretAccessKey, SIGNER_KMS_ENDPOINT: kms.url + '/', SIGNER_KMS_ETH_KEY_ID: 'key-eth', SIGNER_KMS_BTC_KEY_ID: 'key-btc' });
  }
  Object.assign(env, over);
  const code = (ms = Date.now()) => totp.hotp(totp.base32Decode(totpSecret), Math.floor(ms / 30000));
  return { bitcoin, ethereum, net, dir, secret, totpSecret, env, kms, code };
}

module.exports = { call, spawnSigner, kmsStandIn, world, SIGNER };
