// Staff pages added with roles: Roles & permissions (owner), the Owner window (everything
// everyone does, with "Change decision"), and Staff search.
const base = require('./html');
const roles = require('./roles');
const { money, balanceOf } = require('./store');

const esc = base.esc;
const t = (iso, style = 'short') => base.localTime(iso, style);
const player = (db, id) => require('./store').userById(db, id) || undefined; // player index, not a scan (performance, October 2026)
function notice(message = '') {
  if (!message) return '';
  const bad = /\b(not|cannot|must|invalid|too many|already|unavailable|failed|required|choose|only)\b/i.test(message);
  return `<div class="${bad ? 'error' : 'success'}" role="${bad ? 'alert' : 'status'}">${esc(message)}</div>`;
}
const head = (user, title, text, actions = '') => `<section class="page-head"><div><div class="eyebrow">${esc(base.staffEyebrow(user))}</div><h1>${esc(title)}</h1><p class="muted">${text}</p></div>${actions ? `<div class="page-head-actions">${actions}</div>` : ''}</section>`;

// Permissions grouped the way the owner thinks about them.
// Every permission a role can have is listed (saving the matrix keeps exactly what is ticked, so a
// permission left off the page would be dropped from the role on save). Anything not grouped
// below lands in "Other", never off the page.
const GROUPED = [
  ['Players', ['admin_panel', 'chat_restrict', 'suspend_ban', 'usernames', 'cosmetics', 'connections', 'shared_network', 'country_override', 'view_ips', 'view_balances']],
  ['Matches & support', ['support', 'ticket_tools', 'ticket_takeover', 'disputes', 'match_control']],
  ['Money', ['tokens', 'token_requests', 'gift_cards', 'gift_store', 'vip']],
  ['Events & news', ['tournaments', 'giveaways', 'announcements', 'delete_content']],
  ['Platform', ['platform', 'shop', 'audit']],
  ['Finance (changes stay owner only)', ['finance_view', 'finance_withdrawal_review', 'finance_risk']]
];
const GROUPS = (() => {
  const listed = new Set(GROUPED.flatMap(([, keys]) => keys));
  const rest = roles.PERMISSION_KEYS.filter((k) => !listed.has(k) && !roles.OWNER_ONLY.has(k));
  return GROUPED.map(([g, keys]) => [g, keys.filter((k) => roles.PERMISSION_KEYS.includes(k))]).concat(rest.length ? [['Other', rest]] : []);
})();
const permLabel = (key) => roles.PERMISSIONS.find(([k]) => k === key) || [key, key, ''];

function rolesPage(db, user, message = '') {
  const staff = (db.users || []).filter((u) => roles.isStaff(u)).sort((a, b) => roles.rankOf(b) - roles.rankOf(a) || String(a.username).localeCompare(String(b.username)));
  // Two switches per role: "View" (only for areas with a read-only page, roles.VIEWABLE) and
  // "Manage" (the existing permission: opens the page and allows its actions).
  const matrix = GROUPS.map(([group, keys]) => `<tr class="perm-group"><th colspan="5">${esc(group)}</th></tr>` + keys.map((key) => {
    const [, label, help] = permLabel(key);
    const box = (role) => `<td class="perm-manage"><label class="perm-switch"><input type="checkbox" name="perm_${role}_${key}" value="1" ${roles.rolePermissions(db, role).includes(key) ? 'checked' : ''} aria-label="${esc(roles.ROLE_LABELS[role] + ': manage ' + label)}"></label></td>`;
    const view = (role) => roles.VIEWABLE.includes(key) ? `<td class="perm-view"><label class="perm-switch"><input type="checkbox" name="view_${role}_${key}" value="1" ${roles.roleViews(db, role).includes(key) || roles.rolePermissions(db, role).includes(key) ? 'checked' : ''} aria-label="${esc(roles.ROLE_LABELS[role] + ': view ' + label)}"></label></td>` : '<td class="perm-view perm-na" title="No read-only page: managing it is the only access">—</td>';
    return `<tr><td><b>${esc(label)}</b><small>${esc(help)}${roles.VIEWABLE.includes(key) ? '<br><em>View only: ' + esc(roles.VIEW_HELP[key]) + '</em>' : ''}</small></td>${view('admin')}${box('admin')}${view('mod')}${box('mod')}</tr>`;
  }).join('')).join('');
  const staffRow = (u) => {
    const role = roles.roleOf(u);
    if (role === 'owner') return `<div class="staff-row"><span class="staff-row-id">${base.userAvatar(u, 'sm')}<span><b>@${esc(u.username)} ${base.roleTag(u, true)}</b><small>Has every permission. There is only one Admin (the owner).</small></span></span></div>`;
    const own = roles.permissionsOf(db, u);
    const o = u.permissionOverrides || { grant: [], deny: [] };
    const overrides = roles.PERMISSIONS.filter(([k]) => !roles.OWNER_ONLY.has(k)).map(([key, label]) => {
      const state = (o.grant || []).includes(key) ? 'grant' : (o.deny || []).includes(key) ? 'deny' : 'default';
      const fromRole = roles.rolePermissions(db, role).includes(key);
      return `<label class="override-row"><span><b>${esc(label)}</b><small>${fromRole ? 'Role: allowed' : 'Role: not allowed'}${state !== 'default' ? ' · changed for this person' : ''}</small></span><select name="ov_${key}" aria-label="${esc(label)} for @${esc(u.username)}"><option value="default" ${state === 'default' ? 'selected' : ''}>Same as role (${fromRole ? 'yes' : 'no'})</option><option value="grant" ${state === 'grant' ? 'selected' : ''}>Always allow</option><option value="deny" ${state === 'deny' ? 'selected' : ''}>Never allow</option></select></label>`;
    }).join('');
    return `<details class="staff-row"><summary><span class="staff-row-id">${base.userAvatar(u, 'sm')}<span><b>@${esc(u.username)} ${base.roleTag(u, true)}</b><small>${own.size} permission${own.size === 1 ? '' : 's'}${own.has('tokens') ? ' · can give money' : ''} · last seen ${u.lastSeenAt ? t(u.lastSeenAt, 'relative') : 'never'}</small></span></span><span class="button secondary small">Edit</span></summary>
      <div class="staff-row-body">
        <form class="staff-role-form" method="post" action="/admin/roles/${esc(u.id)}/role" data-confirm="Change @${esc(u.username)}'s staff role?" data-confirm-tone="danger">
          <label><span>Role</span><select name="role"><option value="admin" ${role === 'admin' ? 'selected' : ''}>Staff</option><option value="mod" ${role === 'mod' ? 'selected' : ''}>Moderator</option><option value="none">Remove from staff</option></select></label>
          <label class="role-reason"><span>Reason</span><input name="reason" maxlength="300" placeholder="Why (kept in the audit log)"></label>
          <button class="danger small" type="submit">Save role</button>
        </form>
        <form method="post" action="/admin/roles/${esc(u.id)}/role" data-confirm="Remove @${esc(u.username)} from staff? They lose every staff permission right away." data-confirm-tone="danger" data-confirm-title="Remove the role?"><input type="hidden" name="role" value="none"><button class="danger-outline small" type="submit">Remove role</button></form>
        <form method="post" action="/admin/roles/${esc(u.id)}/overrides" class="override-form"><h4>Just for @${esc(u.username)}</h4><p class="muted">Give or take away single permissions for this person only. "Give or remove Tokens" decides who can give money.</p><div class="override-grid">${overrides}</div><label class="role-reason"><span>Reason</span><input name="reason" minlength="5" maxlength="300" required placeholder="Why (kept in the audit log)"></label><button class="primary small" type="submit">Save @${esc(u.username)}'s permissions</button></form>
      </div></details>`;
  };
  return base.layout({ title: 'Roles · Staff', user, active: 'admin', body: `<main class="app-shell admin-shell roles-page">${notice(message)}
    ${head(user, 'Roles and permissions', 'Staff ranks, lowest to highest: <b>Staff</b> &lt; <b>Moderator</b> &lt; <b>Admin</b>. Staff can only act on players ranked below them. You decide what each role may do, and can change it for single people. Giving or changing access needs a fresh <a href="/admin/finance/two-step">two-step code</a> and a reason; removing someone from staff does not.')}
    ${base.adminNav('roles', db, user)}
    <section class="panel roles-add"><div class="panel-head"><div><h3>Give someone a role</h3><span>They get the role's permissions right away and a notification.</span></div></div>
      <form class="roles-add-form" method="post" action="/admin/roles/assign" data-confirm="Give this player a staff role? They will be able to use the staff pages their role allows." data-confirm-tone="danger"><label><span>Username</span><input name="username" maxlength="20" placeholder="e.g. Vortex" required autocomplete="off" data-role-lookup></label><input type="hidden" name="userId" value=""><label><span>Role</span><select name="role"><option value="admin">Staff</option><option value="mod">Moderator</option></select></label><label class="role-reason"><span>Reason</span><input name="reason" minlength="5" maxlength="300" required placeholder="Why (kept in the audit log)"></label><button class="danger" type="submit" data-role-submit disabled>Give role</button></form>
      <div class="role-lookup" id="roleLookup" aria-live="polite"><p class="muted">Type a username to see the player before you give the role.</p></div>
    </section>
    <section class="panel"><div class="panel-head"><div><h3>Staff (${staff.length})</h3><span>Open a person to change their role or their own permissions.</span></div></div><div class="staff-list">${staff.map(staffRow).join('') || '<p class="muted">No staff yet.</p>'}</div></section>
    <section class="panel roles-preview" id="preview"><div class="panel-head"><div><h3>Preview as role</h3><span>See TokenBlox exactly as a role sees it: its menu, pages and buttons, with the role's own permissions. Read-only and only for you: your account and role do not change, nothing can be done in the preview, and it ends after 30 minutes or when you press Exit preview.</span></div></div>
      <form class="roles-preview-form" method="post" action="/admin/preview"><label><span>Role</span><select name="role">${['admin', 'mod'].map((r) => `<option value="${r}">${esc(roles.ROLE_LABELS[r])}</option>`).join('')}</select></label><button class="secondary" type="submit">Start preview</button></form>
    </section>
    <form class="panel roles-matrix" method="post" action="/admin/roles/permissions" data-confirm="Save what Staff and Moderators may see and do? It applies to everyone with that role right away.">
      <div class="panel-head"><div><h3>What each role may see and do</h3><span><b>View</b> opens the area's page read-only (its buttons are off and the server refuses every change). <b>Manage</b> opens it and allows its actions, so it includes View. Areas without a read-only page show "—". The Admin (owner) always has everything; Roles, the Owner window and Security are for the Admin only.</span></div><button class="primary small" type="submit">Save role permissions</button></div>
      <div class="panel-body"><label class="role-reason"><span>Reason</span><input name="reason" minlength="5" maxlength="300" required placeholder="Why (kept in the audit log)"></label></div><div class="table-wrap"><table class="perm-table perm-table-split"><thead><tr><th rowspan="2">Permission</th><th colspan="2">${base.roleTag({ staffRole: 'admin' }, true)}</th><th colspan="2">${base.roleTag({ staffRole: 'mod' }, true)}</th></tr><tr><th>View</th><th>Manage</th><th>View</th><th>Manage</th></tr></thead><tbody>${matrix}</tbody></table></div>
    </form>
  </main>` });
}

const KINDS = {
  all: () => true,
  decisions: (e) => require('./v9').REVERSIBLE_ACTIONS.has(e.action) && !e.reversedAt,
  money: (e) => /token|gift_card|vip|shop|tip|prize|refund|settled/.test(e.action),
  matches: (e) => e.targetType === 'match' || /^match_|^staff_match_/.test(e.action),
  support: (e) => e.targetType === 'support' || /^support_/.test(e.action),
  accounts: (e) => e.targetType === 'user',
  tournaments: (e) => e.targetType === 'tournament' || /^tournament_/.test(e.action)
};
const ACTION_WORDS = {
  token_admin_adjustment: 'changed Tokens', token_request_approve: 'approved a Token request', token_request_reject: 'rejected a Token request',
  vip_granted: 'gave VIP', vip_removed: 'removed VIP', chat_restricted: 'restricted match chat', chat_restriction_lifted: 'lifted a chat restriction',
  username_changed: 'changed a username', account_standing_changed: 'changed an account standing', admin_user_ban: 'blocked an account', admin_user_unban: 'unblocked an account',
  admin_user_hide_profile: 'hid a profile', admin_user_show_profile: 'showed a profile', admin_user_hide_leaderboard: 'removed a player from the leaderboard', admin_user_show_leaderboard: 'put a player back on the leaderboard',
  profile_cosmetic_granted: 'gave a profile item', profile_cosmetic_revoked: 'took a profile item', token_requests_blocked: 'blocked Token requests', token_requests_unblocked: 'allowed Token requests',
  shared_network_allowed: 'allowed a shared connection', shared_network_blocked: 'protected a shared connection', gift_card_disabled: 'disabled a gift card', gift_card_enabled: 'enabled a gift card',
  support_resolved: 'resolved a ticket', staff_match_award_creator: 'awarded a match to the creator', staff_match_award_joiner: 'awarded a match to the joiner', staff_match_no_contest: 'refunded a match (no contest)',
  match_settled: 'match result confirmed', match_refund: 'match refunded', staff_role_changed: 'changed a staff role', role_permissions_updated: 'changed role permissions', staff_overrides_updated: 'changed someone\'s permissions',
  owner_changed_decision: 'changed a decision', match_created: 'created a match', match_joined: 'joined a match', shop_sticker_bought: 'bought a sticker', shop_tool_used: 'used a Shop tool'
};
function describeValue(v) {
  if (v === null || v === undefined || v === '') return '—';
  if (typeof v !== 'object') return String(v);
  return Object.entries(v).filter(([, x]) => x !== null && x !== undefined && x !== '' && typeof x !== 'object').slice(0, 5).map(([k, x]) => k + ': ' + x).join(' · ') || '—';
}

function activityPage(db, user, filters = {}, message = '') {
  const v9 = require('./v9');
  // Many rows keep their reason inside "after"; it is shown and searched like a top-level one (audit review, October 2026).
  const why = (e) => e.reason || (e.after && typeof e.after === 'object' && typeof e.after.reason === 'string' ? e.after.reason : '');
  const who = String(filters.who || 'all'), kind = KINDS[filters.kind] ? String(filters.kind) : 'all';
  const q = String(filters.q || '').trim().toLowerCase().slice(0, 60);
  const staffIds = new Set((db.users || []).filter((u) => roles.isStaff(u)).map((u) => u.id));
  let list = (db.auditLog || []).slice().reverse().filter(KINDS[kind]);
  if (who === 'staff') list = list.filter((e) => staffIds.has(e.actorUserId) || e.actorDiscordId);
  else if (who === 'players') list = list.filter((e) => e.actorUserId && !staffIds.has(e.actorUserId));
  else if (/^usr_/.test(who)) list = list.filter((e) => e.actorUserId === who);
  if (q) list = list.filter((e) => [e.action, e.targetId, why(e), player(db, e.actorUserId)?.username, e.targetType === 'user' ? player(db, e.targetId)?.username : ''].some((x) => String(x || '').toLowerCase().includes(q)));
  const total = list.length, pages = Math.max(1, Math.ceil(total / 50));
  const page = Math.min(pages, Math.max(1, Math.floor(Number(filters.page) || 1)));
  list = list.slice((page - 1) * 50, page * 50);
  const weekAgo = Date.now() - 7 * 86400000;
  const staffCards = (db.users || []).filter((u) => roles.isStaff(u)).map((u) => {
    const mine = (db.auditLog || []).filter((e) => e.actorUserId === u.id);
    const week = mine.filter((e) => Date.parse(e.createdAt || 0) >= weekAgo).length;
    const changed = mine.filter((e) => e.reversedAt).length;
    return `<a class="staff-card" href="/admin/activity?who=${esc(u.id)}">${base.userAvatar(u, 'sm')}<span><b>@${esc(u.username)} ${base.roleTag(u, true)}</b><small>${week} action${week === 1 ? '' : 's'} this week${changed ? ' · ' + changed + ' changed by you' : ''}${mine.length ? ' · last ' + t(mine[mine.length - 1].createdAt, 'relative') : ''}</small></span></a>`;
  }).join('');
  const qs = (extra = {}) => { const p = new URLSearchParams(); const v = { who, kind, q: filters.q || '', page, ...extra }; if (v.who !== 'all') p.set('who', v.who); if (v.kind !== 'all') p.set('kind', v.kind); if (v.q) p.set('q', v.q); if (Number(v.page) > 1) p.set('page', v.page); const s = p.toString(); return '/admin/activity' + (s ? '?' + s : ''); };
  const row = (e) => {
    const actor = player(db, e.actorUserId);
    const target = e.targetType === 'user' ? player(db, e.targetId) : null;
    const link = e.targetType === 'match' ? '/matches/' + e.targetId : e.targetType === 'support' ? '/support/' + e.targetId : e.targetType === 'tournament' ? '/tournaments/' + e.targetId : target ? '/admin/players?q=' + encodeURIComponent(target.username) : '';
    const words = ACTION_WORDS[e.action] || String(e.action || '').replaceAll('_', ' ');
    const isMatch = e.targetType === 'match';
    const reversible = v9.REVERSIBLE_ACTIONS.has(e.action) && !e.reversedAt && (!isMatch || db.matches.some((m) => m.id === e.targetId && m.joinerId && !m.tournamentId && m.source !== 'tournament'));
    const m = isMatch ? db.matches.find((x) => x.id === e.targetId) : null;
    const change = reversible ? `<details class="change-decision"><summary class="button danger-outline small">Change decision</summary><form method="post" action="/admin/activity/${esc(e.id)}/reverse" data-confirm="${isMatch ? 'Change this match result? Payouts and refunds are taken back and paid again through the ledger. A player who already spent winnings can go below 0.' : 'Undo this decision? The player is notified with your reason.'}" data-confirm-tone="danger" data-confirm-title="Change this decision?">${isMatch && m ? `<label><span>New decision</span><select name="outcome" required><option value="">Choose…</option><option value="award_creator">@${esc(player(db, m.creatorId)?.username || 'creator')} side wins</option>${m.joinerId ? `<option value="award_joiner">@${esc(player(db, m.joinerId)?.username || 'joiner')} side wins</option>` : ''}<option value="no_contest">No contest (refund everyone)</option></select></label>` : ''}<label><span>Reason · shown to the people affected</span><input name="reason" minlength="5" maxlength="300" required placeholder="Why you are changing it"></label><button class="danger small" type="submit">${isMatch ? 'Change result' : 'Undo it'}</button></form></details>` : '';
    return `<div class="act-row${e.reversedAt ? ' reversed' : ''}${staffIds.has(e.actorUserId) ? ' by-staff' : ''}">
      <time class="act-time" datetime="${esc(e.createdAt)}" data-local="short">${esc(String(e.createdAt || '').slice(0, 16).replace('T', ' '))}</time>
      <div class="act-main"><b>${actor ? '@' + esc(actor.username) + ' ' + base.roleTag(actor, true) : e.actorDiscordId ? 'Discord staff' : 'System'}</b> <span>${esc(words)}</span>${target ? ` <a href="${link}">@${esc(target.username)}</a>` : link ? ` <a href="${link}">${esc(e.targetId)}</a>` : ''}
        ${e.before !== undefined && e.before !== null || e.after ? `<small class="act-diff">${e.before !== undefined && e.before !== null ? '<em>Before</em> ' + esc(describeValue(e.before)) + ' → ' : ''}<em>After</em> ${esc(describeValue(e.after))}</small>` : ''}
        ${why(e) ? `<small class="act-reason">Reason: ${esc(why(e))}</small>` : ''}
        ${e.reversedAt ? `<small class="act-reversed">Changed by the owner ${t(e.reversedAt, 'relative')}${e.reversedReason ? ': ' + esc(e.reversedReason) : ''}</small>` : ''}
      </div>${change}</div>`;
  };
  const staffOptions = (db.users || []).filter((u) => roles.isStaff(u)).map((u) => `<option value="${esc(u.id)}" ${who === u.id ? 'selected' : ''}>@${esc(u.username)} (${esc(roles.ROLE_LABELS[roles.roleOf(u)])})</option>`).join('');
  return base.layout({ title: 'Owner window', user, active: 'admin', body: `<main class="app-shell admin-shell activity-page">${notice(message)}
    ${head(user, 'Owner window', 'Everything everyone does on TokenBlox, newest first: staff decisions, player actions, money and matches. Any staff decision with <b>Change decision</b> can be undone or changed.')}
    ${base.adminNav('activity', db, user)}
    ${roles.isOwner(user) ? require('./trailer').panel(db, esc, 'activity') : ''}
    <section class="staff-cards">${staffCards}</section>
    <form class="filter-bar" method="get" action="/admin/activity">
      <select name="who" aria-label="Who"><option value="all">Everyone</option><option value="staff" ${who === 'staff' ? 'selected' : ''}>All staff</option><option value="players" ${who === 'players' ? 'selected' : ''}>Players only</option>${staffOptions}</select>
      <select name="kind" aria-label="What"><option value="all">Everything</option><option value="decisions" ${kind === 'decisions' ? 'selected' : ''}>Decisions you can change</option><option value="money" ${kind === 'money' ? 'selected' : ''}>Money</option><option value="matches" ${kind === 'matches' ? 'selected' : ''}>Matches</option><option value="support" ${kind === 'support' ? 'selected' : ''}>Support</option><option value="accounts" ${kind === 'accounts' ? 'selected' : ''}>Player accounts</option><option value="tournaments" ${kind === 'tournaments' ? 'selected' : ''}>Tournaments</option></select>
      <input name="q" value="${esc(filters.q || '')}" placeholder="Search name, action or ID" aria-label="Search activity">
      <button class="primary" type="submit">Show</button>${who !== 'all' || kind !== 'all' || q ? '<a class="button ghost" href="/admin/activity">Reset</a>' : ''}
    </form>
    <section class="panel act-list">${list.length ? list.map(row).join('') : '<div class="empty-state compact"><b>Nothing here</b><span>Try another filter.</span></div>'}</section>
    ${pages > 1 ? `<nav class="pager">${page > 1 ? `<a class="button secondary small" href="${qs({ page: page - 1 })}">← Newer</a>` : '<span></span>'}<span class="muted">Page ${page} of ${pages} · ${total} events</span>${page < pages ? `<a class="button secondary small" href="${qs({ page: page + 1 })}">Older →</a>` : '<span></span>'}</nav>` : `<p class="muted pager-note">${total} event${total === 1 ? '' : 's'}</p>`}
  </main>` });
}

// One search for staff: players (staff included), matches, private codes, tickets,
// tournaments and gift cards. Each group only appears for staff whose role covers it.
function searchResults(db, user, rawQuery) {
  const q = String(rawQuery || '').trim().replace(/^@/, '').slice(0, 60);
  const lower = q.toLowerCase();
  if (!q) return { q, groups: [] };
  const has = (v) => String(v || '').toLowerCase().includes(lower);
  const groups = [];
  if (roles.can(db, user, 'admin_panel')) {
    const seesBalances = roles.can(db, user, 'view_balances');
    const players = (db.users || []).filter((u) => [u.username, u.displayName, u.discordUsername, u.discordId, u.id, u.connections?.roblox?.username].some(has)).slice(0, 12);
    groups.push(['Players', players.map((u) => ({ href: '/admin/players?q=' + encodeURIComponent(u.username) + '&open=' + u.id + (u.isAdmin ? '&filter=staff' : ''), title: '@' + u.username, tag: base.roleTag(u, true), text: [u.displayName && u.displayName !== u.username ? u.displayName : '', seesBalances ? money(balanceOf(db, u.id)) : '', u.bannedAt ? 'blocked' : ''].filter(Boolean).join(' · ') }))]);
  }
  if (roles.can(db, user, 'disputes') || roles.can(db, user, 'support')) {
    const upper = q.toUpperCase().replace(/[\s-]/g, '');
    const matches = (db.matches || []).filter((m) => has(m.id) || (m.privateCode && m.privateCode === upper) || [m.creatorId, m.joinerId].some((id) => has(player(db, id)?.username))).slice(-12).reverse();
    groups.push(['Matches', matches.map((m) => ({ href: '/matches/' + m.id, title: m.mode + ' · ' + m.region + ' · ' + money(m.entryCents), text: [player(db, m.creatorId), player(db, m.joinerId)].filter(Boolean).map((u) => '@' + u.username).join(' vs ') + ' · ' + String(m.status).replace('_', ' ') + (m.privateCode === upper ? ' · private code' : '') }))]);
  }
  if (roles.can(db, user, 'support')) {
    const tickets = (db.supportRequests || []).filter((r) => require('./support').websiteAccess(db, user, r)).filter((r) => has(r.id) || has(r.subject) || has(r.category) || has(player(db, r.userId)?.username) || has(r.discordUsername)).slice(-12).reverse();
    groups.push(['Support tickets', tickets.map((r) => ({ href: '/support/' + r.id, title: r.subject || r.category || r.id, text: require('./support').requesterLabel(db, r) + ' · ' + r.status }))]);
  }
  if (roles.can(db, user, 'tournaments')) {
    const trn = (db.tournaments || []).filter((x) => has(x.id) || has(x.title)).slice(-8).reverse();
    groups.push(['Tournaments', trn.map((x) => ({ href: '/tournaments/' + x.id, title: x.title, text: x.status }))]);
  }
  if (roles.can(db, user, 'gift_cards')) {
    const cards = (db.giftCards || []).filter((c) => has(c.label) || has(c.id) || (c.codeHint && has(c.codeHint))).slice(-8).reverse();
    groups.push(['Gift cards', cards.map((c) => ({ href: '/admin/gift-cards?q=' + encodeURIComponent(c.label || c.id), title: c.label || c.id, text: money(c.amountCents) + (c.disabledAt ? ' · disabled' : '') }))]);
  }
  return { q, groups: groups.filter(([, items]) => items.length) };
}

function searchPage(db, user, rawQuery) {
  const { q, groups } = searchResults(db, user, rawQuery);
  const count = groups.reduce((n, [, items]) => n + items.length, 0);
  return base.layout({ title: 'Staff search', user, active: 'admin', body: `<main class="app-shell admin-shell staff-search-page">
    ${head(user, 'Staff search', q ? count + ' result' + (count === 1 ? '' : 's') + ' for "' + esc(q) + '"' : 'Search players, matches (ID or private code), tickets, tournaments and gift cards.')}
    ${base.adminNav('', db, user)}
    <form class="admin-filter-bar" method="get" action="/admin/search"><input name="q" value="${esc(q)}" placeholder="Name, Discord, Roblox, match ID, private code, ticket…" aria-label="Staff search" autofocus><button class="primary" type="submit">Search</button></form>
    ${q && !groups.length ? '<section class="panel"><div class="empty-state compact"><b>Nothing found</b><span>Check the spelling, or search by ID.</span></div></section>' : ''}
    ${groups.map(([label, items]) => `<section class="panel search-group"><div class="panel-head"><h3>${esc(label)}</h3><span>${items.length}</span></div><div class="search-hits">${items.map((x) => `<a class="search-hit" href="${esc(x.href)}"><b>${esc(x.title)} ${x.tag || ''}</b><small>${esc(x.text || '')}</small></a>`).join('')}</div></section>`).join('')}
  </main>` });
}

// The player shown in Roles → Give someone a role before the role is given.
function roleLookupCard(db, u) {
  const roblox = u.connections?.roblox?.connected ? u.connections.roblox.username : null;
  const role = roles.roleOf(u);
  const s = require('./store').userStats(db, u.id, require('./store').statsIndex(db)); // the shared index, not full scans (performance, October 2026)
  return `<article class="role-lookup-card">${base.userAvatar(u, 'lg')}<div class="role-lookup-text"><b>${esc(u.displayName || u.username)}</b><small>@${esc(u.username)}${role ? ' · ' + esc(roles.ROLE_LABELS[role] || role) : ' · Player'}${u.bannedAt ? ' · <em class="danger-text">Blocked</em>' : ''}</small><span>${roblox ? 'Roblox @' + esc(roblox) : 'Roblox not linked'}${u.discordUsername ? ' · Discord @' + esc(u.discordUsername) : ''} · joined ${base.localTime(u.createdAt, 'date')} · ${s.wins}W ${s.losses}L</span></div><a class="button secondary small" href="/players/${encodeURIComponent(u.username)}" target="_blank" rel="noopener">View profile ↗</a></article>`;
}

module.exports = { roleLookupCard, rolesPage, activityPage, searchPage, searchResults };
