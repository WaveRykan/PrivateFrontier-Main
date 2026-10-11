'use strict';
// Shared by the browser checks in scripts/perf/: finds playwright-core and a Chromium.
//
//   const { chromium, exe } = require('./browser')('opening fade check');
//
// playwright-core is a pinned devDependency (falls back to PLAYWRIGHT_CORE_DIR or
// /opt/node-tools/node_modules). Chromium is, in this order: PW_CHROMIUM (used alone when set),
// the sandbox copy in /opt/pw-browsers, then the browser playwright-core itself installs
// (`npx playwright-core install --with-deps chromium`, honours PLAYWRIGHT_BROWSERS_PATH).
//
// Locally a missing browser skips the check (exit 0). In CI (CI=true, set by GitHub Actions) or
// with PF_REQUIRE_BROWSER=1 it FAILS instead, so a browser suite can never pass by not running.
const fs = require('fs');
const path = require('path');

const isFile = (p) => { try { return Boolean(p) && fs.statSync(p).isFile(); } catch { return false; } };

function browserRequired(env = process.env) {
  return /^(1|true|yes)$/i.test(String(env.PF_REQUIRE_BROWSER || '')) || /^(1|true|yes)$/i.test(String(env.CI || ''));
}

function missing(label, what) {
  if (browserRequired()) {
    console.error(`${label} FAILED: ${what}. Browser checks may not be skipped here (CI or PF_REQUIRE_BROWSER=1 is set). ` +
      'Install the pinned browser with `npx playwright-core install --with-deps chromium` (or set PW_CHROMIUM to a Chromium executable).');
    process.exit(1);
  }
  console.log(`${what}: ${label} skipped`);
  process.exit(0);
}

module.exports = function findBrowser(label) {
  let chromium;
  try { ({ chromium } = require('playwright-core')); } catch {
    try { ({ chromium } = require(path.join(process.env.PLAYWRIGHT_CORE_DIR || '/opt/node-tools/node_modules', 'playwright-core'))); } catch { missing(label, 'playwright-core is not installed'); }
  }
  let candidates;
  if (process.env.PW_CHROMIUM) candidates = [process.env.PW_CHROMIUM];
  else {
    let bundled = '';
    try { bundled = chromium.executablePath(); } catch {}
    candidates = ['/opt/pw-browsers/chromium-1194/chrome-linux/chrome', '/opt/pw-browsers/chromium/chrome-linux/chrome', '/opt/pw-browsers/chromium', bundled];
  }
  const exe = candidates.find(isFile);
  if (!exe) missing(label, 'No Chromium found (looked at ' + candidates.filter(Boolean).join(', ') + ')');
  return { chromium, exe };
};
module.exports.browserRequired = browserRequired;
