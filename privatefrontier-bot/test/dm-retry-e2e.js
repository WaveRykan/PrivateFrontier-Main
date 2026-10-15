'use strict';
// Notification DMs (bug audit, October 2026), with the real website (sandbox copy, preview dummy
// data) and the real bot on the repo's fake Discord:
//  - a DM whose "delivered" answer does not reach the website (restarting: network error, busy:
//    503) is sent ONCE; only the answer is repeated on the next poll;
//  - one passing Discord error (outage) does not drop the DM: it goes out on the next poll;
//  - a player who closed their DMs is reported once and never retried.
// Each case runs in its own process (the bot is a single module with process-wide state).
//   node test/dm-retry-e2e.js
const path = require('path');
const fs = require('fs');
const os = require('os');
const Module = require('module');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');

let discordjs;
try { discordjs = require('discord.js'); } catch {
  if (/^(1|true|yes)$/i.test(String(process.env.CI || '')) || /^(1|true|yes)$/i.test(String(process.env.PF_REQUIRE_BROWSER || ''))) { console.error('dm retry e2e FAILED: discord.js is not installed in privatefrontier-bot. Run npm install --ignore-scripts there first.'); process.exit(1); }
  console.log('dm retry e2e skipped: discord.js is not installed in privatefrontier-bot (run npm install there first)');
  process.exit(0);
}

const CASES = {
  neterror: { ackFaults: 1, polls: 3, expect: { dms: 1, delivered: true, failed: false } },
  busy503: { ackFaults: 5, polls: 7, expect: { dms: 1, delivered: true, failed: false } },
  discord500: { discordFaults: 1, polls: 3, expect: { dms: 1, delivered: true, failed: false } },
  dmsClosed: { closed: true, polls: 3, expect: { dms: 0, delivered: false, failed: true, sendTries: 1 } }
};

if (!process.argv[2]) {
  for (const name of Object.keys(CASES)) {
    const out = JSON.parse(execFileSync(process.execPath, [__filename, name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim().split('\n').pop());
    const e = CASES[name].expect;
    assert.equal(out.dms, e.dms, name + ': DMs sent to the player');
    assert.equal(out.delivered, e.delivered, name + ': marked delivered on the website');
    assert.equal(out.failed, e.failed, name + ': marked failed on the website');
    if (e.sendTries) assert.equal(out.sendTries, e.sendTries, name + ': send attempts');
    console.log('ok - ' + name + ' ' + JSON.stringify(out));
  }
  console.log('TokenBlox dm retry e2e passed');
  process.exit(0);
}

const CASE = CASES[process.argv[2]];
const BOT = path.join(__dirname, '..');
const WEB = path.join(BOT, '..', 'privatefrontier-v2');
const harness = require(path.join(WEB, 'scripts', 'perf', 'harness.js'));
const port = harness.randomPort();
process.env.LEDGER_SECRET = 'dm-retry-ledger-secret-' + port;
delete process.env.NODE_ENV;
const KEY = 'perf-test-bot-key-0123456789abcdef0123';
const SITE = 'http://127.0.0.1:' + port;
const { createGuild } = require(path.join(BOT, 'test', 'mock-guild.js'));
const GUILD = '600000000000000001';
const G = createGuild({ id: GUILD, ownerId: '900000000000000999', roleIds: [] });
const BOT_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-dm-retry-bot-'));
Object.assign(process.env, { DISCORD_TOKEN: 'test-token-never-sent', DISCORD_CLIENT_ID: '700000000000000002', DISCORD_GUILD_ID: GUILD, PRIVATEFRONTIER_URL: SITE, PRIVATEFRONTIER_API_URL: SITE, BOT_API_KEY: KEY, TOKENBLOX_BOT_DATA_DIR: BOT_DATA });
console.warn = () => {};

const realFetch = global.fetch;
let inflight = 0, lastActivity = Date.now(), ackFaults = 0;
global.fetch = async (url, opts) => {
  const u = String(url);
  if (!u.startsWith(SITE + '/')) throw new Error('refused: ' + u);
  lastActivity = Date.now();
  if (/\/api\/bot\/notifications\/ntf_[a-f0-9]+\/dm$/.test(u) && /"ok":true/.test(String(opts?.body || '')) && ackFaults > 0) {
    ackFaults--;
    if (process.argv[2] === 'busy503') return new Response('{"message":"TokenBlox is busy. Try again in a moment."}', { status: 503 });
    throw new TypeError('fetch failed (website restarting)');
  }
  inflight++;
  try { return await realFetch(url, opts); } finally { inflight--; lastActivity = Date.now(); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function idle() { for (;;) { await sleep(40); if (inflight === 0 && Date.now() - lastActivity > 150) return; } }

let currentClient = null;
class FakeClient {
  constructor() { this.handlers = {}; this.user = { id: G.BOT_ID, tag: 'TokenBlox Test#0000', setPresence() {} }; this.guilds = { cache: new Map([[GUILD, G.guild]]), fetch: async () => G.guild }; this.channels = G.discord.client.channels; this.users = G.users; currentClient = this; }
  on(e, fn) { this.handlers[e] = fn; return this; }
  once(e, fn) { this.handlers[e] = fn; return this; }
  async login() { return 'test'; }
  destroy() {}
}
class FakeREST { setToken() { return this; } async put() { return []; } }
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'discord.js') return { ...discordjs, Client: FakeClient, REST: FakeREST };
  if (request === 'dotenv') return { config: () => ({ parsed: {} }) };
  return originalLoad.call(this, request, parent, isMain);
};

(async () => {
  const box = harness.sandbox('pf-dm-retry-');
  process.on('exit', () => { box.cleanup(); fs.rmSync(BOT_DATA, { recursive: true, force: true }); });
  const { db, ids } = require(path.join(WEB, 'preview', 'seed.js'))(box.dir);
  const vortex = db.users.find((u) => u.id === ids.vortex.id);
  const ntf = { id: 'ntf_' + '7'.repeat(16), userId: vortex.id, type: 'tip_received', title: 'You got a tip', message: '@Jinx tipped you 5 Tokens.', href: '/transactions', createdAt: new Date().toISOString(), readAt: null };
  db.notifications.push(ntf);
  fs.writeFileSync(box.dbFile, JSON.stringify(db));
  G.member(vortex.discordId, { name: 'vortex' });
  const server = await harness.startServer(box.dir, port, { LEDGER_SECRET: process.env.LEDGER_SECRET });
  try {
    require(path.join(BOT, 'src', 'index.js'));
    const loops = [];
    const realSetInterval = global.setInterval;
    global.setInterval = (fn, ms) => { loops.push({ fn, ms }); return { unref() {}, ref() {} }; };
    try { currentClient.handlers.clientReady(currentClient); } finally { global.setInterval = realSetInterval; }
    await idle();
    const dmLoops = loops.filter((l) => l.ms === 5000).map((l) => l.fn);
    let sendTries = 0;
    const realFetchUser = G.users.fetch;
    let discordFaults = CASE.discordFaults || 0;
    G.users.fetch = async (uid) => {
      sendTries++;
      if (discordFaults > 0) { discordFaults--; throw Object.assign(new Error('Service Unavailable'), { status: 503 }); }
      if (CASE.closed) throw Object.assign(new Error('Cannot send messages to this user'), { code: 50007 });
      return realFetchUser(uid);
    };
    ackFaults = CASE.ackFaults || 0;
    for (let i = 0; i < CASE.polls; i++) { for (const fn of dmLoops) await fn(); await idle(); }
    await sleep(300);
    const saved = JSON.parse(fs.readFileSync(box.dbFile, 'utf8')).notifications.find((n) => n.id === ntf.id);
    console.log(JSON.stringify({ dms: G.dms.filter((d) => d.to === vortex.discordId).length, delivered: Boolean(saved.dmDeliveredAt), failed: Boolean(saved.dmFailedAt), sendTries }));
  } finally { await harness.stopServer(server); }
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
