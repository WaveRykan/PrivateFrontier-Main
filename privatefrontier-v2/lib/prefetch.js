// Hover prefetch: the browser loads a page while the mouse rests on its link, so the click
// feels instant (Chrome / Edge speculation rules). Only plain read-only pages may be loaded
// ahead: a page that changes something when opened (marks notifications read, resets filters,
// starts a payment, signs in or out, downloads) is refused on the server, whatever the browser
// asks for. Match rooms are left out too (opening one marks its notifications read). The page
// script reloads a prefetched page that is more than 30 seconds old.

const READ_ONLY_PAGES = new Set([
  '/matches', '/matches/create', '/history', '/tournaments', '/leaderboard', '/giveaways', '/referrals',
  '/shop', '/vip', '/wallet', '/transactions', '/profile', '/support', '/settings', '/players', '/search',
  '/rules', '/terms', '/privacy',
  '/admin', '/admin/players', '/admin/matches', '/admin/support', '/admin/tournaments', '/admin/gift-cards',
  '/admin/platform', '/admin/audit', '/admin/roles', '/admin/activity', '/admin/finance', '/admin/analytics',
  '/admin/countries', '/admin/security', '/admin/shop'
]);
const READ_ONLY_PATTERNS = [/^\/players\/[A-Za-z0-9_.-]{1,40}$/, /^\/tournaments\/trn_[a-f0-9]+$/];
// Query keys that only choose what to show.
const VIEW_KEYS = new Set(['tab', 'mode', 'type', 'page', 'filter', 'sort', 'stage', 'range', 'period', 'view', 'status', 'region', 'game', 'q']);

function isPrefetch(req) {
  const purpose = String(req.headers['sec-purpose'] || req.headers.purpose || '').toLowerCase();
  return purpose.includes('prefetch') || purpose.includes('prerender');
}
function allowed(pathname, searchParams) {
  if (!READ_ONLY_PAGES.has(pathname) && !READ_ONLY_PATTERNS.some((re) => re.test(pathname))) return false;
  for (const key of searchParams.keys()) if (!VIEW_KEYS.has(key)) return false;
  return true;
}
// The rules the page hands to the browser (the server check above is what keeps it safe).
const RULES = JSON.stringify({
  prefetch: [{
    where: { and: [
      { href_matches: '/*' },
      { not: { selector_matches: '[data-no-prefetch], [download], [target=_blank], form a' } },
      { not: { href_matches: ['/notifications*', '/teams*', '/matches/mat_*', '/auth/*', '/logout*', '/connections*', '/onboarding*', '/wallet/orders/*', '/__preview*', '/ref/*', '/*\\?*reset=*', '/*.csv*', '/support-files/*'] } }
    ] },
    eagerness: 'moderate'
  }]
}).replace(/</g, '\\u003c');
const MAX_AGE_MS = 30000;

module.exports = { isPrefetch, allowed, RULES, MAX_AGE_MS, READ_ONLY_PAGES };
