// "Getting started" guide (Release B): a short checklist on the home page for new players, from
// signing in to reporting a result. Steps tick themselves from what the player has done; the
// player can hide it with one click (user.guideDismissedAt). Never shown to staff, to players
// with 3 or more finished matches or to accounts older than 30 days, so returning players
// never see it. Account setup itself (Discord, platform and region, Roblox through Bloxlink)
// stays in lib/onboarding.js.
const { matchesOf } = require('./store');
const progression = require('./progression');

const DAY = 86400000;

function shouldShow(db, user, nowMs = Date.now()) {
  if (!user || user.isAdmin || user.guideDismissedAt) return false;
  const created = Date.parse(user.createdAt || 0);
  if (Number.isFinite(created) && created > 0 && nowMs - created > 30 * DAY) return false;
  return matchesOf(db, user.id).filter((m) => m.status === 'settled').length < 3;
}

function steps(db, user) {
  const mine = matchesOf(db, user.id);
  const started = mine.some((m) => m.startedAt || ['active', 'confirming', 'disputed', 'staff_review', 'settled'].includes(m.status));
  const finished = mine.some((m) => m.status === 'settled');
  const tier = progression.tierFor(user);
  return [
    { title: 'Sign in with Discord', text: 'Done. TokenBlox uses your Discord account; no password to remember.', done: true },
    { title: 'Verify Roblox', text: 'Bloxlink confirms the Roblox account you play with. Opponents see your Roblox username.', done: Boolean(user.connections?.roblox?.connected), href: '/connections/roblox', cta: 'Verify' },
    { title: 'Set up your profile', text: 'Pick an avatar, title and border. Platform and region help others find fair matches.', done: Boolean(user.profileCosmetics && Object.values(user.profileCosmetics).some(Boolean)), href: '/profile?customize=1', cta: 'Customize' },
    { title: 'Find or create a match', text: 'Join an open match on Matches, or create your own with the rules you want.', done: mine.length > 0, href: '/matches', cta: 'Matches' },
    { title: 'Join and press Ready', text: 'When both sides press Ready the match starts and the opponent is shown.', done: started, href: '/matches', cta: 'Open' },
    { title: 'Play and report the result', text: 'Record your game, then both captains report the winner. Disagreements go to staff.', done: finished, href: '/history', cta: 'History' },
    { title: 'Ranks and progression', text: 'Your first ' + progression.PLACEMENT_MATCHES + ' matches place you; then wins raise your rating and your rank on the leaderboard.' + (tier.key === 'unranked' ? '' : (() => { const pos = require('./playercard').rankPosition(db, user); return pos ? ' You are rank #' + pos + '.' : ''; })()), done: tier.key !== 'unranked', href: '/leaderboard?metric=rating', cta: 'Leaderboard' },
    { title: 'Need help?', text: 'Open a ticket any time: staff answer on the website and in Discord.', done: false, href: '/support', cta: 'Support', info: true }
  ];
}

function card(db, user) {
  if (!shouldShow(db, user)) return '';
  const { esc } = require('./html');
  const list = steps(db, user), tasks = list.filter((s) => !s.info);
  const done = tasks.filter((s) => s.done).length;
  return `<section class="gs-card panel" aria-labelledby="gsTitle">
    <header class="gs-head"><div><div class="eyebrow">NEW HERE?</div><h2 id="gsTitle">Getting started</h2><p class="muted">${done} of ${tasks.length} done. Each step ticks itself when you do it.</p></div>
      <form method="post" action="/guide/dismiss"><button class="ghost small" type="submit">Hide guide</button></form></header>
    <ol class="gs-steps">${list.map((s, i) => `<li class="gs-step${s.done ? ' done' : ''}${s.info ? ' info' : ''}"><span class="gs-num" aria-hidden="true">${s.done ? '✓' : i + 1}</span><div><b>${esc(s.title)}</b><small>${esc(s.text)}</small></div>${s.href && !s.done ? `<a class="button secondary small" href="${esc(s.href)}">${esc(s.cta)}</a>` : ''}</li>`).join('')}</ol>
  </section>`;
}

module.exports = { shouldShow, steps, card };
