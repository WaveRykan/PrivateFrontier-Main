'use strict';
// Test-only preload (node -r scripts/helpers/slow-action-hook.js server.js), used by
// scripts/serialize-smoke.js: shortens the one-at-a-time limit to SLOW_HOOK_LIMIT_MS and adds a
// POST /__test/slow action that changes a player, waits past the limit and then tries to save,
// and a POST /__test/fast one. server.js never loads this file.
const path = require('path');
const dir = process.cwd();
const security = require(path.join(dir, 'lib', 'security.js'));
const store = require(path.join(dir, 'lib', 'store.js'));
const LIMIT = Number(process.env.SLOW_HOOK_LIMIT_MS || 300);
const serialize = security.serialize;
security.serialize = (fn, timeoutMs, onAbandon) => serialize(fn, Math.min(timeoutMs === undefined ? LIMIT : timeoutMs, LIMIT), onAbandon);
// Every request reaches analyticsRoutes.handle before the 404 page, so the test routes live there.
const routes = require(path.join(dir, 'lib', 'analyticsRoutes.js'));
const handle = routes.handle;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
routes.handle = async (ctx) => {
  const { req, res, pathname, url } = ctx;
  if (!pathname.startsWith('/__test/') || req.method !== 'POST') return handle(ctx);
  const db = store.loadDb();
  const user = db.users.find((u) => u.id === url.searchParams.get('user'));
  user.displayName = url.searchParams.get('name');
  user.displayNameChangedAt = new Date().toISOString();
  if (pathname === '/__test/slow') {
    if (url.searchParams.get('headers')) { res.writeHead(200, { 'content-type': 'text/plain' }); res.write('started\n'); }
    await sleep(Number(url.searchParams.get('ms') || 1500));
  }
  store.saveDb(db); // refused (ACTION_ABANDONED) once the lock stopped the action
  if (!res.headersSent) res.writeHead(200, { 'content-type': 'text/plain' });
  res.end('saved');
  return true;
};
