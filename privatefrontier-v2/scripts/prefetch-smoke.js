// Hover prefetch (lib/prefetch.js): read-only pages only; pages that change something when
// opened are refused when the browser asks for them ahead of a click.
const assert = require('assert');
const p = require('../lib/prefetch');
const ok = (u) => { const x = new URL(u, 'http://t'); return p.allowed(x.pathname, x.searchParams); };
for (const u of ['/matches', '/shop?tab=titles', '/admin/countries', '/players/Vortex', '/tournaments/trn_ab12', '/transactions?type=shop', '/matches?mode=1v1'])
  assert.ok(ok(u), u + ' may be prefetched');
for (const u of ['/notifications', '/notifications/ntf_1/open', '/teams', '/matches?reset=1', '/matches/mat_ab12', '/logout', '/auth/discord',
  '/wallet/orders/ord_1/pay', '/admin/security/backups/x', '/admin/analytics/export.csv?type=ledger', '/connections/roblox', '/onboarding', '/__preview/login', '/shop?tab=titles&buy=1'])
  assert.ok(!ok(u), u + ' must never be prefetched');
assert.ok(p.isPrefetch({ headers: { 'sec-purpose': 'prefetch;prerender' } }));
assert.ok(p.isPrefetch({ headers: { purpose: 'prefetch' } }));
assert.ok(!p.isPrefetch({ headers: {} }));
const rules = JSON.parse(p.RULES);
assert.equal(rules.prefetch[0].eagerness, 'moderate');
assert.ok(!p.RULES.includes('<'), 'the rules can sit inside a script tag');
console.log('TokenBlox prefetch tests passed');
