'use strict';
// Versions of the site files the pages link (?v=...), taken from their content instead of a number
// typed by hand. A hand-typed version was once missed (two different stylesheets under the same
// number), and because any ?v= was cached for a year, one early request pinned the old stylesheet
// at a Cloudflare location under the new number (frontend audit, October 2026). The server now
// marks a file cacheable for a year only when the requested version is the one made from what it
// actually sends (server.js serveStatic).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { stripCss } = require('./cssStrip');

const APP = path.join(__dirname, '..');
const FILES = { '/styles.css': path.join(APP, 'public', 'styles.css'), '/app.js': path.join(APP, 'public', 'app.js') };
const cache = new Map(); // url -> { mtimeMs, version, checkedAt }

// The body the server sends for a file: the stylesheet without comments and indentation.
function servedBody(url, raw) { return url === '/styles.css' ? Buffer.from(stripCss(raw.toString('utf8'))) : raw; }

// A number made from the SHA-1 of the served body (the first 12 hex digits, up to 15 decimal digits:
// digits so every `?v=\d+` check keeps working); checked against the file at most once a second.
// The page and the file always come from this one process (a single replica), so a page can never
// name a version the server does not have. With several replicas a deploy would need both sides
// to roll out together.
function version(url) {
  const file = FILES[url];
  if (!file) return '';
  const hit = cache.get(url), now = Date.now();
  if (hit && now - hit.checkedAt < 1000) return hit.version;
  let mtimeMs = 0;
  try { mtimeMs = fs.statSync(file).mtimeMs; } catch { return hit ? hit.version : ''; }
  if (hit && hit.mtimeMs === mtimeMs) { hit.checkedAt = now; return hit.version; }
  const v = String(parseInt(crypto.createHash('sha1').update(servedBody(url, fs.readFileSync(file))).digest('hex').slice(0, 12), 16));
  cache.set(url, { mtimeMs, version: v, checkedAt: now });
  return v;
}

module.exports = { version, FILES };
