// Hover prefetch (lib/prefetch.js): read-only pages only; pages that change something when
// opened are refused when the browser asks for them ahead of a click.
const assert = require('assert');
const p = require('../lib/prefetch');
const ok = (u) => { const x = new URL(u, 'http://t'); return p.allowed(x.pathname, x.searchParams); };
for (const u of ['/matches', '/shop?tab=titles', '/admin/countries', '/players/Vortex', '/tournaments/trn_ab12', '/transactions?type=shop', '/matches?mode=1v1', '/dashboard', '/gift-cards', '/admin/gift-store'])
  assert.ok(ok(u), u + ' may be prefetched');
for (const u of ['/notifications', '/notifications/ntf_1/open', '/teams', '/matches?reset=1', '/matches/mat_ab12', '/support/sup_ab12', '/admin/disputes', '/logout', '/auth/discord',
  '/wallet/orders/ord_1/pay', '/admin/security/backups/x', '/admin/analytics/export.csv?type=ledger', '/connections/roblox', '/onboarding', '/__preview/login', '/shop?tab=titles&buy=1'])
  assert.ok(!ok(u), u + ' must never be prefetched');
assert.ok(p.isPrefetch({ headers: { 'sec-purpose': 'prefetch;prerender' } }));
assert.ok(p.isPrefetch({ headers: { purpose: 'prefetch' } }));
assert.ok(!p.isPrefetch({ headers: {} }));
assert.ok(p.isPrefetch({ headers: { 'x-pf-prefetch': '1' } }), 'the site script\'s own hover prefetch counts');
// In-place navigation (public/app.js) only counts scripts and files the server marked as its own,
// so something injected on the way (Cloudflare's JavaScript Detections script carries the page's
// nonce) cannot force full reloads. Every script tag the server writes must therefore be marked:
// data-soft (cleans up), data-page (needs a normal load), data-layout, or a data-pf-asset file.
{
  const fs = require('fs'), path = require('path'), dir = path.join(__dirname, '..', 'lib');
  const files = [...fs.readdirSync(dir).filter((f) => f.endsWith('.js') && f !== 'csp.js').map((f) => path.join(dir, f)), path.join(__dirname, '..', 'server.js')];
  for (const file of files) {
    for (const tag of fs.readFileSync(file, 'utf8').match(/<script\b[^>]*>/g) || []) {
      const ok = /\bsrc=/.test(tag) ? /data-pf-asset/.test(tag) : /type="application\/json"/.test(tag) || (/nonce=/.test(tag) && /data-(soft|page|layout)\b/.test(tag));
      assert.ok(ok, path.basename(file) + ': mark this script for in-place navigation: ' + tag);
    }
  }
  const html = fs.readFileSync(path.join(dir, 'html.js'), 'utf8');
  // The ?v= is the content version from lib/assets.js (digits), never a hand-typed number.
  assert.ok(html.includes('<link rel="stylesheet" href="/styles.css?v=${require(\'./assets\').version(\'/styles.css\')}" data-pf-asset>'), 'the stylesheet is marked as the site\'s own file, under its content version');
  assert.ok(html.includes('<script src="/app.js?v=\'+require(\'./assets\').version(\'/app.js\')+\'" defer data-pf-asset>'), 'app.js is marked as the site\'s own file, under its content version');
  const app = fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8');
  assert.ok(app.includes("[data-pf-asset]") && app.includes("hasAttribute('data-page')") && app.includes('cf-mitigated'), 'app.js compares only marked scripts and files, and reloads on a Cloudflare challenge');
}
console.log('TokenBlox prefetch tests passed');
