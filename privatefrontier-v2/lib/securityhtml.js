// Admin -> Security (owner only): what protects TokenBlox, what happened recently, the Token
// integrity check, blocked addresses, backups and the protection settings.
const base = require('./html');
const security = require('./security');
const { money } = require('./store');

const esc = base.esc;
const t = (iso, style = 'short') => base.localTime(iso, style);
const player = (db, id) => require('./store').userById(db, id) || undefined; // player index, not a scan (performance, October 2026)
function notice(message = '') {
  if (!message) return '';
  const bad = /\b(not|cannot|must|invalid|failed|refused|only)\b/i.test(message);
  return `<div class="${bad ? 'error' : 'success'}" role="${bad ? 'alert' : 'status'}">${esc(message)}</div>`;
}
const SEVERITY = { critical: 'Critical', high: 'High', medium: 'Medium', info: 'Info' };
const sevChip = (s) => `<span class="sec-sev sec-sev-${esc(SEVERITY[s] ? s : 'info')}">${esc(SEVERITY[s] || 'Info')}</span>`;
const EVENT_WORDS = {
  ledger_tampered: 'Ledger changed outside TokenBlox', transactions_paused: 'Token actions paused', double_refund: 'Refund paid twice',
  double_prize: 'Prize paid twice', overpaid: 'Match paid out too much', orphan_lock: 'Entry stuck outside a match', double_report: 'Duplicate result report',
  gift_overused: 'Gift card over its limit', gift_double_redeem: 'Gift card redeemed twice', gift_missing_credit: 'Gift card use without a credit',
  double_token_request: 'Token request paid twice', double_giveaway_prize: 'Giveaway prize paid twice', giveaway_not_winner: 'Giveaway prize to a non-winner',
  tip_overpaid: 'Tip credited too much', negative_balance: 'Negative balance', double_tournament_prize: 'Tournament prize paid twice', fast_gain: 'Fast Token gain',
  ip_blocked: 'Address blocked', request_filtered: 'Attack request blocked', csrf_blocked: 'Cross-site form blocked', bot_api_auth_failed: 'Bot API wrong key',
  oauth_state_failed: 'Sign-in check failed', oauth_bot_account: 'Bot account sign-in', oauth_bad_identity: 'Bad Discord identity', signup_young_discord: 'New Discord account refused',
  signup_network_limit: 'Too many sign-ups from one network', banned_signin: 'Blocked account tried to sign in', banned_network_signin: 'Sign-in from a blocked network',
  staff_signin: 'Staff sign-in', staff_signin_new_device: 'Staff sign-in from a new device', staff_mint_limit: 'Staff Token limit reached', staff_self_credit: 'Staff credit to own connection',
  large_token_adjustment: 'Large Token adjustment', ledger_key_local: 'Ledger key on the data disk', ledger_key_mismatch: 'Ledger key differs from data/ledger.key', bot_key_weak: 'Weak bot key', backup_failed: 'Backup failed',
  error_burst: 'Many server errors', server_slow: 'Server slow', memory_high: 'High memory use', server_error: 'Server error', db_restored: 'Database restored from backup', tick_job_failed: 'Background job failing',
  ledger_resealed: 'Ledger accepted by the owner', ledger_head_accepted: 'Ledger end accepted by the owner', manual_block: 'Address blocked by the owner',
  cf_edge_secret_missing: 'Cloudflare edge secret missing',
  bloxlink_key_refused: 'Bloxlink refused the API key'
};
const eventWord = (type) => EVENT_WORDS[type] || String(type || '').replace(/_/g, ' ');

// The protections the owner asked for, with what TokenBlox itself does about each and what
// still has to be switched on in front of the site.
function protections(db, state) {
  const sealOk = !(state.lastIssues || []).some((i) => i.key === 'ledger_tampered');
  const backups = security.listBackups();
  const lastBackup = backups[0];
  const fresh = lastBackup && Date.now() - Date.parse(lastBackup.at) < 2 * 3600000;
  const sec = db.settings.security || {};
  return [
    ['DDoS protection', 'Flooding the site offline', 'Critical', 'partial', 'Slow and idle connections are cut (15 s header limit), each address may hold 80 connections, uploads are limited to 4 at a time, and floods are answered cheaply before the database is touched. Absorbing a real DDoS needs an edge network: see the checklist below.'],
    ['Web Application Firewall', 'Malicious requests and exploits', 'Critical', 'on', 'Every request is filtered first: unusual methods, path tricks (../), scanner paths (wp-admin, .env, .php, db.json…), script and SQL injection patterns. Repeat offenders are blocked for 15 minutes.'],
    ['API rate limiting', 'Excessive requests and abuse', 'Critical', 'on', 'Per address: 600 pages, 120 actions and 20 sign-ins a minute. Per player: 40 actions a minute on each route, 15 on Wallet, Shop, VIP and giveaways. The bot API locks out wrong keys after 10 tries.'],
    ['Anti-bot protection', 'Automated sign-ups and spam', 'High', 'on', 'Discord-only sign-in, bot accounts refused, Discord accounts must be ' + Number(sec.minDiscordAgeDays || 0) + '+ days old, at most ' + Number(sec.maxNewAccountsPerIpPerDay || 0) + ' new accounts per network per day, server membership screening respected.'],
    ['Login protection', 'Account attacks', 'Critical', 'on', 'No passwords to guess: sign-in goes through Discord with a one-time state check. Failed sign-ins count as strikes, sessions are stored hashed, a new sign-in replaces the old session, players stay signed in (never signed out for inactivity; logout, revocation, bans and suspensions end a session), staff sessions only while active (7 days at most).'],
    ['SQL injection prevention', 'Malicious database queries', 'Critical', 'on', 'TokenBlox has no SQL database (it stores data as JSON and never builds queries from text), so there is nothing to inject into. Injection patterns are still blocked by the filter.'],
    ['XSS and CSRF protection', 'Browser attacks and forged actions', 'Critical', 'on', 'Strict Content-Security-Policy with a fresh nonce per page (injected scripts cannot run), all text escaped, forms from other websites refused (Origin check) on top of SameSite cookies.'],
    ['Token and wallet security', 'Fake balances, duplication, payout abuse', 'Critical', sealOk ? 'on' : 'alert', 'Money actions run one at a time (no double spends), double clicks run once, amounts must be whole cents, every transaction is sealed in a chain, and an integrity check looks for duplicated money every 5 minutes. Hand edits pause Token actions automatically.'],
    ['Admin panel security', 'Unauthorized admin access', 'Critical', 'on', 'Every staff route checks a permission, staff can only act on lower ranks, this page is owner-only, staff Token creation is limited to ' + money(Number(sec.staffDailyMintCents || 0)) + ' a day, and staff cannot credit their own connection or redeem their own gift cards.'],
    ['Database security', 'Unauthorized data access', 'Critical', 'on', 'db.json is never served (blocked by name), files are written with owner-only permissions and fsync, session tokens are hashed, and replacing db.json with an older copy is detected.'],
    ['Monitoring and alerts', 'Unnoticed attacks and failures', 'High', 'on', 'Security events are recorded below; high and critical ones notify the owner on the site and by TokenBlox Bot DM. Server errors, slowness and memory are watched every minute.'],
    ['Automatic backups', 'Permanent data loss', 'Critical', fresh ? 'on' : 'alert', 'A compressed copy of the database every hour (72 kept) plus one per day (30 kept), with the uploaded files (profile backgrounds, chat and ticket uploads, gift store pictures), each stored once. A missing or unreadable db.json is restored from the newest good backup automatically, files included. Keep BACKUP_DIR on a different disk.'],
    ['Session security', 'Stolen or planted sign-ins', 'High', 'on', 'HttpOnly, SameSite and (on HTTPS) Secure cookies; a cookie planted by another site counts as signed out; at most 10 sessions per player.'],
    ['Safe uploads', 'Malware and oversized files', 'High', 'on', 'Only checked image, PDF and text types, size checked before reading, opened in a sandbox, non-images always download.']
  ];
}

function securityPage(db, user, message = '') {
  const state = db.securityState || {};
  const issues = state.lastIssues || [];
  const events = (db.securityEvents || []).slice().reverse();
  const dayAgo = Date.now() - 86400000;
  const today = events.filter((e) => Date.parse(e.lastAt || e.at) >= dayAgo);
  const serious = today.filter((e) => e.severity === 'high' || e.severity === 'critical');
  const blocked = security.blockedList();
  const backups = security.listBackups();
  const sec = db.settings.security || {};
  const tamperIssue = issues.find((i) => i.key === 'ledger_tampered');
  const tampered = Boolean(tamperIssue);
  // Every transaction seal checks out and only the saved end point differs (security.verifyLedger).
  const headOnly = Boolean(tamperIssue?.head);
  const keySource = security.ledgerKeySource();
  const statusWord = { on: 'On', partial: 'In-app + edge', alert: 'Check' };

  const stat = (label, value, sub, tone = '') => `<article class="stat ${tone}"><div class="stat-label">${esc(label)}</div><div class="stat-value">${esc(value)}</div><div class="stat-sub">${esc(sub)}</div></article>`;
  const rows = protections(db, state).map(([name, prevents, priority, status, how]) => `<tr><td><b>${esc(name)}</b><small>${esc(prevents)}</small></td><td><span class="sec-prio sec-prio-${esc(priority.toLowerCase())}">${esc(priority)}</span></td><td><span class="sec-status sec-status-${esc(status)}">${esc(statusWord[status])}</span></td><td class="sec-how">${esc(how)}</td></tr>`).join('');

  const issueList = issues.length ? issues.map((i) => `<li>${sevChip(i.severity)}<span><b>${esc(eventWord(i.key.split(':')[0]))}</b><small>${esc(i.text)}</small></span></li>`).join('') : '<li class="sec-empty">No problems found. Every Token is accounted for.</li>';
  const eventRows = events.slice(0, 100).map((e) => {
    const who = e.userId ? player(db, e.userId) : null;
    return `<tr><td>${sevChip(e.severity)}</td><td><b>${esc(eventWord(e.type))}</b>${e.count > 1 ? ` <span class="sec-count">×${esc(e.count)}</span>` : ''}<small>${esc(e.detail)}</small></td><td>${who ? '@' + esc(who.username) : ''}${e.ip ? `<small class="sec-ip">${esc(e.ip)}</small>` : ''}</td><td>${t(e.lastAt || e.at, 'relative')}</td></tr>`;
  }).join('') || '<tr><td colspan="4" class="sec-empty">No security events yet.</td></tr>';
  const blockedRows = blocked.map((b) => `<tr><td class="sec-ip">${esc(b.ip)}</td><td>${esc(b.reason)}</td><td>${t(b.until, 'relative')}</td><td><form method="post" action="/admin/security/unblock"><input type="hidden" name="ip" value="${esc(b.ip)}"><button class="secondary small" type="submit">Unblock</button></form></td></tr>`).join('') || '<tr><td colspan="4" class="sec-empty">No address is blocked right now.</td></tr>';
  const backupRows = backups.slice(0, 20).map((b) => `<tr><td>${esc(b.name.startsWith('daily-') ? 'Daily' : 'Hourly')}</td><td>${t(b.at, 'datetime')}</td><td>${esc((b.bytes / 1024).toFixed(1))} KB</td><td>${(() => { const n = security.backupFileCount(b.name); return n === null ? '<span class="muted">Database only</span>' : esc(String(n)); })()}</td><td><a class="button secondary small" href="/admin/security/backups/${encodeURIComponent(b.name)}">Download</a></td></tr>`).join('') || '<tr><td colspan="5" class="sec-empty">No backups yet. The first one is made a few seconds after the server starts.</td></tr>';
  const num = (name, label, value, min, max, help) => `<label class="field"><span>${esc(label)}</span><input type="number" name="${name}" value="${esc(value)}" min="${min}" max="${max}" step="1" required><small>${esc(help)}</small></label>`;

  return base.layout({ title: 'Security · Staff', user, active: 'admin', body: `<main class="app-shell admin-shell security-page">${notice(message)}
    <section class="page-head"><div><div class="eyebrow">${esc(base.staffEyebrow(user))}</div><h1>Security</h1><p class="muted">How TokenBlox protects players, Tokens and staff tools, what happened recently, and the backups. Only the owner can see this page.</p></div><div class="page-actions"><form method="post" action="/admin/security/check"><button class="primary" type="submit">Run the Token check now</button></form></div></section>
    ${base.adminNav('security', db, user)}
    ${tampered && headOnly ? `<section class="sec-alert" role="alert"><b>The Token ledger no longer ends where TokenBlox last saved it.</b><span>${esc(tamperIssue.text)} Every transaction still has a valid seal, so none was edited; only the saved end point differs. Transactions written after the older copy was made may be missing. Token actions, matches, the Shop and tips were paused, and Real Money stays closed until this is accepted. Compare with a backup below. When you are sure the data is right, accept the current end here and then resume in Admin → Platform.</span><form method="post" action="/admin/security/reseal" data-confirm="Accept the ledger as it ends now? No transaction is changed or sealed again: TokenBlox records the current last transaction as the saved end point. Transactions missing since the old end point stay missing. Only do this after checking it." data-confirm-tone="danger"><input type="hidden" name="scope" value="head"><label class="field"><span>Type ACCEPT to confirm</span><input name="confirm" autocomplete="off" required></label><button class="danger" type="submit">Accept current ledger end</button></form></section>` : ''}
    ${tampered && !headOnly ? `<section class="sec-alert" role="alert"><b>The Token ledger was changed outside TokenBlox.</b><span>${esc(issues.find((i) => i.key === 'ledger_tampered').text)} Token actions, matches, the Shop and tips were paused. Compare with a backup below. When you are sure the data is right, accept it here and then resume in Admin → Platform.</span><form method="post" action="/admin/security/reseal" data-confirm="Accept the current ledger as correct? Every transaction is sealed again as it is now. Only do this after checking it." data-confirm-tone="danger"><label class="field"><span>Type ACCEPT to confirm</span><input name="confirm" autocomplete="off" required></label><button class="danger" type="submit">Accept the current ledger</button></form></section>` : ''}
    <section class="admin-command-stats sec-stats">
      ${stat('TOKEN CHECK', tampered ? 'Changed!' : issues.length ? issues.length + ' to check' : 'All clear', state.lastCheckAt ? 'checked ' + new Date(state.lastCheckAt).toISOString().slice(11, 16) + ' UTC' : 'not run yet', tampered ? 'bad' : issues.length ? 'warn' : 'good')}
      ${stat('EVENTS (24 H)', String(today.length), serious.length + ' high or critical', serious.length ? 'warn' : 'good')}
      ${stat('BLOCKED NOW', String(blocked.length), 'addresses, 15 minutes each', blocked.length ? 'warn' : '')}
      ${stat('LAST BACKUP', backups[0] ? new Date(backups[0].at).toISOString().slice(11, 16) + ' UTC' : 'None yet', backups.length + ' kept', backups[0] && Date.now() - Date.parse(backups[0].at) < 2 * 3600000 ? 'good' : 'warn')}
    </section>
    <section class="panel"><div class="panel-head"><div><h3>Protections</h3><span>Everything on this list runs inside TokenBlox. DDoS absorption also needs the edge setup at the bottom.</span></div></div>
      <div class="table-wrap"><table class="sec-table sec-protections"><thead><tr><th>Protection</th><th>Priority</th><th>Status</th><th>What TokenBlox does</th></tr></thead><tbody>${rows}</tbody></table></div></section>
    <div class="sec-grid">
      <section class="panel" id="integrity"><div class="panel-head"><div><h3>Token integrity</h3><span>Looks for duplicated or created Tokens every 5 minutes. Seal key: ${keySource === 'env' ? 'LEDGER_SECRET (outside the data folder)' : keySource === 'file' ? 'data/ledger.key (for stronger protection, set LEDGER_SECRET to exactly this file\'s contents, never a new value)' : 'NOT AVAILABLE: transactions are not being sealed'}.</span></div></div><ul class="sec-issues">${issueList}</ul></section>
      <section class="panel" id="blocked"><div class="panel-head"><div><h3>Blocked addresses</h3><span>Addresses that kept hitting limits or sending attacks. Blocks end on their own.</span></div></div>
        <div class="table-wrap"><table class="sec-table"><thead><tr><th>Address</th><th>Why</th><th>Until</th><th></th></tr></thead><tbody>${blockedRows}</tbody></table></div>
        <form class="sec-inline-form" method="post" action="/admin/security/block"><label class="field"><span>Block an address now</span><input name="ip" placeholder="203.0.113.7" required maxlength="45" autocomplete="off"></label><label class="field"><span>Minutes</span><input type="number" name="minutes" value="60" min="5" max="10080" required></label><button class="danger" type="submit">Block</button></form>
        <p class="muted sec-note">For a permanent block of a player's network use Block on their profile (Admin → Players).</p></section>
    </div>
    <section class="panel"><div class="panel-head"><div><h3>Security events</h3><span>The latest 100. Repeats within a minute are counted on one line.</span></div></div>
      <div class="table-wrap"><table class="sec-table sec-events"><thead><tr><th>Level</th><th>What happened</th><th>Who</th><th>When</th></tr></thead><tbody>${eventRows}</tbody></table></div></section>
    <div class="sec-grid">
      <section class="panel" id="backups"><div class="panel-head"><div><h3>Backups</h3><span>Compressed copies of the database and the uploaded files (backups folder: ${esc(process.env.BACKUP_DIR ? 'BACKUP_DIR' : 'data/backups')}; each distinct file is stored once in its files/ folder). Downloads hold the database only, with every player's data: keep them private.</span></div><form method="post" action="/admin/security/backup"><button class="secondary small" type="submit">Back up now</button></form></div>
        <div class="table-wrap"><table class="sec-table"><thead><tr><th>Kind</th><th>Made</th><th>Size</th><th>Files</th><th></th></tr></thead><tbody>${backupRows}</tbody></table></div>
        <p class="muted sec-note">To restore: stop the website, run <code>node scripts/restore-backup.js &lt;file&gt;</code>, start it again. It puts back db.json and the backup's uploaded files (missing or changed ones; newer files stay). On a new server, copy the whole backups folder (with files/) first. If db.json goes missing or unreadable, the newest good backup is restored automatically, files included.</p></section>
      <form class="panel sec-settings" id="security-settings" method="post" action="/admin/security/settings"><div class="panel-head"><div><h3>Settings</h3><span>Sign-in and money limits.</span></div><button class="primary small" type="submit">Save</button></div>
        <div class="sec-fields">
          ${num('minDiscordAgeDays', 'Minimum Discord account age (days)', sec.minDiscordAgeDays, 0, 365, 'New TokenBlox accounts only. 0 turns it off.')}
          ${num('maxNewAccountsPerIpPerDay', 'New accounts per network per day', sec.maxNewAccountsPerIpPerDay, 0, 100, '0 turns it off.')}
          ${num('staffDailyMintTokens', 'Staff Token limit per 24 hours', Math.round(Number(sec.staffDailyMintCents || 0) / 100), 0, 10000000, 'Adjustments, approvals, gift cards and giveaways by Admins and Mods. 0 = no limit.')}
          ${num('gainAlertTokens', 'Alert when a player gains more than (Tokens per hour)', Math.round(Number(sec.gainAlertCents || 0) / 100), 1, 10000000, 'Counts winnings, tips, gifts and prizes.')}
        </div>
        <p class="muted sec-note">Sessions: players stay signed in, also after closing the browser or days away; each visit renews the session, and it ends only on logout, “sign out other sessions”, a ban or suspension, or after 400 days without any visit (the longest a browser keeps a cookie). Staff, Moderator and Owner sessions end after 3 days without recorded activity (the background heartbeat of a tab in use keeps them alive) and never last longer than 7 days, even with activity; every sign-in asks for Discord authorization.</p>
        <label class="check-inline"><input type="checkbox" name="autoPauseOnTamper" value="1" ${sec.autoPauseOnTamper !== false ? 'checked' : ''}> Pause Token actions automatically if the ledger was changed outside TokenBlox</label>
      </form>
    </div>
    <section class="panel sec-edge"><div class="panel-head"><div><h3>Edge setup (outside TokenBlox)</h3><span>A website cannot absorb a large DDoS by itself. Put a protective network in front of it, for example Cloudflare (free plan is enough to start).</span></div></div>
      <ol>
        <li><b>Proxy the domain</b> through Cloudflare (orange cloud) and turn on <i>Always Use HTTPS</i> and HSTS.</li>
        <li><b>Real visitor addresses</b>: set <code>TRUST_PROXY=cloudflare</code> and a long random <code>CF_EDGE_SECRET</code>, and add a Cloudflare Transform Rule that sets the request header <code>X-TokenBlox-Edge</code> to that secret. Then set <code>CF_EDGE_REQUIRED=1</code> so the Railway address cannot be used to go around Cloudflare (TokenBlox Bot keeps working).</li>
        <li><b>WAF</b>: turn on the Cloudflare Managed Ruleset and OWASP Core Ruleset; block methods other than GET, HEAD and POST.</li>
        <li><b>Rate rules</b>: /auth/discord 10 a minute, /wallet and /shop 15 a minute, everything else 300 a minute with a challenge.</li>
        <li><b>Bots</b>: Bot Fight Mode, and a Managed Challenge on /login.</li>
        <li><b>Staff area</b>: a Cloudflare Access policy on /admin so only staff emails can reach it (a second lock in front of Discord sign-in).</li>
        <li><b>Secrets</b>: keep <code>LEDGER_SECRET</code> unchanged forever (on a site that already uses <code>data/ledger.key</code>, set it to exactly that file's contents, never a new value) and keep <code>BOT_API_KEY</code> 32+ characters, both outside the data folder; put <code>BACKUP_DIR</code> on another disk.</li>
        <li><b>Under attack</b>: switch on Cloudflare's <i>Under Attack</i> mode and pause features in Admin → Platform.</li>
      </ol></section>
  </main>` });
}

module.exports = { securityPage, eventWord };
