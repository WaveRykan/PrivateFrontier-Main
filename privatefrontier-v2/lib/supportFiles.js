'use strict';
// Evidence posted in a synced ticket's Discord room (owner request, October 2026). TokenBlox Bot
// sends Discord's file links; those links expire, so the website keeps its own copy. The copy is
// made by the server tick (`sync`), never inside a request, with the same file checks as website
// uploads (type list and file signature), and served only through /support-files/<id> to the
// people who may see the ticket. Discord-only tickets are never shown on the website, so their
// files are not copied.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DATA_DIR, id } = require('./store');
const { discordOnly } = require('./support');

const DISCORD_CDN = /^https:\/\/(cdn\.discordapp\.com|media\.discordapp\.net)\//i;
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_TRIES = 3;
const PER_RUN = 5;
// Tests only (never in production): fetch Discord's files from a local stand-in server.
function fetchUrl(url) {
  const base = process.env.NODE_ENV !== 'production' && process.env.DISCORD_CDN_TEST_BASE;
  return base ? url.replace(DISCORD_CDN, String(base).replace(/\/+$/, '') + '/') : url;
}

function pendingFiles(db) {
  const out = [];
  for (const request of db.supportRequests || []) {
    if (discordOnly(request)) continue;
    for (const message of request.messages || []) {
      if (message.source !== 'discord') continue;
      for (const a of message.attachments || []) {
        if (a.source === 'discord' && !a.storageName && !a.saveFailed && DISCORD_CDN.test(String(a.url || ''))) out.push({ requestId: request.id, messageId: message.id, ref: a.discordRef || a.id, url: a.url, mime: String(a.mime || '').split(';')[0].trim().toLowerCase() });
        if (out.length >= PER_RUN) return out;
      }
    }
  }
  return out;
}
function findAttachment(db, job) {
  const request = (db.supportRequests || []).find((r) => r.id === job.requestId);
  const message = request && (request.messages || []).find((m) => m.id === job.messageId);
  return message && (message.attachments || []).find((a) => (a.discordRef || a.id) === job.ref && !a.storageName) || null;
}
async function download(job, fetchImpl) {
  const { safeSupportTypes, attachmentContentLooksSafe } = require('./v9');
  const ext = safeSupportTypes.get(job.mime);
  if (!ext) return { error: 'type', final: true };
  const r = await fetchImpl(fetchUrl(job.url), { signal: AbortSignal.timeout(15000), redirect: 'error' });
  if (!r.ok) return { error: 'http ' + r.status, final: r.status === 404 || r.status === 403 };
  if (Number(r.headers.get('content-length') || 0) > MAX_BYTES) return { error: 'size', final: true };
  const data = Buffer.from(await r.arrayBuffer());
  if (data.length > MAX_BYTES) return { error: 'size', final: true };
  if (!attachmentContentLooksSafe(job.mime, data)) return { error: 'content', final: true };
  return { data, ext };
}
async function sync(loadDb, saveDb, { fetchImpl = fetch, serialize = null } = {}) {
  const run = serialize || require('./security').serialize;
  const jobs = await run(async () => pendingFiles(loadDb()));
  if (!jobs.length) return { saved: 0 };
  const results = [];
  for (const job of jobs) {
    try { results.push({ job, result: await download(job, fetchImpl) }); }
    catch (err) { results.push({ job, result: { error: String(err.message || err).slice(0, 80) } }); }
  }
  return run(async () => {
    const db = loadDb();
    let saved = 0, changed = false;
    for (const { job, result } of results) {
      const a = findAttachment(db, job);
      if (!a) continue;
      changed = true;
      if (result.data) {
        const dir = path.join(DATA_DIR, 'uploads'); fs.mkdirSync(dir, { recursive: true });
        const storageName = crypto.randomBytes(18).toString('hex') + '.' + result.ext;
        fs.writeFileSync(path.join(dir, storageName), result.data);
        // A website attachment from now on: served by /support-files/<id> to the ticket's people.
        a.discordRef = a.discordRef || a.id;
        a.id = id('att');
        a.storageName = storageName;
        a.mime = job.mime;
        a.size = result.data.length;
        a.kind = job.mime.startsWith('image/') ? 'image' : 'file';
        a.url = '/support-files/' + a.id;
        a.savedAt = new Date().toISOString();
        saved++;
      } else {
        a.saveTries = Number(a.saveTries || 0) + 1;
        a.saveError = result.error;
        if (result.final || a.saveTries >= MAX_TRIES) a.saveFailed = true;
      }
    }
    if (changed) saveDb(db);
    return { saved };
  });
}

module.exports = { sync, pendingFiles, DISCORD_CDN, MAX_BYTES };
