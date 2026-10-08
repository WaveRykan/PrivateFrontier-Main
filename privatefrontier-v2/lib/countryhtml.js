// Admin → Countries and the money terms pages (phase F7).
const base = require('./html');
const countries = require('./countries');
const terms = require('./terms');
const mfa = require('./mfa');
const roles = require('./roles');

const esc = base.esc;
function notice(message = '') {
  if (!message) return '';
  const bad = /\b(not|cannot|must|first|only|choose)\b/i.test(message);
  return `<div class="${bad ? 'error' : 'success'}" role="${bad ? 'alert' : 'status'}">${esc(message)}</div>`;
}

function countriesPage(db, user, session, q = '', message = '') {
  const owner = roles.isOwner(user);
  const fresh = owner && mfa.enabled(user) && mfa.fresh(session, require('./financeAdmin').settings(db).mfaWindowMinutes);
  const lock = fresh ? '' : ' disabled';
  const query = String(q || '').trim().toLowerCase();
  const shown = countries.COUNTRIES.filter((c) => !query || c.name.toLowerCase().includes(query) || c.code.toLowerCase() === query);
  const feats = countries.FEATURES;
  const featureSelect = `<select name="feature" aria-label="Feature"${lock}>${feats.map(([k, label, money]) => `<option value="${k}">${esc(label)}${money ? ' (money)' : ''}</option>`).join('')}</select><select name="allow" aria-label="Allow or block"${lock}><option value="1">Allow</option><option value="0">Block</option></select>`;
  const rows = shown.map((c) => `<tr><td><input type="checkbox" name="code" value="${c.code}" form="bulkForm" aria-label="${esc(c.name)}"${lock}></td><td><b>${esc(c.name)}</b> <small>${c.code}</small></td>${feats.map(([k]) => { const on = countries.allowed(db, c.code, k); return `<td class="ctry-cell ${on ? 'on' : 'off'}" title="${on ? 'Allowed' : 'Blocked'}">${on ? '✓' : '✕'}</td>`; }).join('')}</tr>`).join('');
  const cfg = countries.config(db);
  return base.layout({ title: 'Country Restrictions · Staff', user, active: 'admin', body: `<main class="app-shell admin-shell finance-page">${notice(message)}
    <section class="page-head"><div><div class="eyebrow">${esc(base.staffEyebrow(user))}</div><h1>Country Restrictions</h1><p class="muted">Which countries can use each part of TokenBlox. Money features are blocked everywhere until you allow them after legal review. The country comes from Cloudflare (trusted edge only) and the player's country of residence; for money features both must match. Blocking never removes balances, and withdrawals and refunds owed stay available.</p></div></section>
    ${base.adminNav('countries', db, user)}
    ${fresh ? '' : `<div class="notice-bar"><b>READ ONLY</b><span>${owner ? 'Confirm your two-step code in Admin → Finance to change country rules.' : 'Only the owner can change country rules.'}</span></div>`}
    <section class="panel"><div class="panel-body fin-stack">
      <form method="get" action="/admin/countries" class="fin-inline" role="search"><input name="q" value="${esc(q)}" placeholder="Search countries (name or code)" aria-label="Search countries"><button class="secondary small" type="submit">Search</button>${q ? '<a class="button secondary small" href="/admin/countries">Clear</a>' : ''}</form>
      <form id="bulkForm" method="post" action="/admin/countries/rules" class="fin-inline"><input type="hidden" name="q" value="${esc(q)}">${featureSelect}<button class="primary small" type="submit"${lock}>Apply to ticked countries</button></form>
      <form method="post" action="/admin/countries/rules" class="fin-inline" data-confirm="Apply this to all ${shown.length} countries shown?"><input type="hidden" name="q" value="${esc(q)}">${shown.map((c) => `<input type="hidden" name="code" value="${c.code}">`).join('')}${featureSelect}<button class="secondary small" type="submit"${lock}>Apply to all ${shown.length} shown</button></form>
      <form method="post" action="/admin/countries/unknown" class="fin-inline"><input type="hidden" name="allow" value="${cfg.unknownSite ? '0' : '1'}"><span>When the country is unknown, the website is <b>${cfg.unknownSite ? 'open' : 'closed'}</b> (money features are always closed).</span><button class="secondary small" type="submit"${lock}>${cfg.unknownSite ? 'Close it' : 'Open it'}</button></form>
    </div></section>
    ${(() => { const hist = (db.auditLog || []).filter((e) => /^country_/.test(e.action)).slice().reverse().slice(0, 50); const who = (uid) => (db.users || []).find((u) => u.id === uid)?.username || uid; return `<details class="panel ctry-history"${hist.length ? '' : ''}><summary class="panel-body"><b>Change history</b> (${hist.length})</summary><div class="table-wrap"><table class="sec-table"><thead><tr><th>When</th><th>Who</th><th>Change</th><th>Countries</th></tr></thead><tbody>${hist.map((e) => `<tr><td>${base.localTime(e.createdAt, 'datetime')}</td><td>@${esc(who(e.actorUserId))}</td><td>${e.action === 'country_unknown_site' ? 'Unknown country: website ' + (e.after?.allow ? 'open' : 'closed') : esc((countries.FEATURES.find(([k]) => k === e.after?.feature) || [])[1] || e.after?.feature || '') + ': ' + (e.after?.allow ? 'allowed' : 'blocked')}</td><td>${esc((e.after?.countries || []).join(', '))}</td></tr>`).join('') || '<tr><td colspan="4" class="sec-empty">No changes yet.</td></tr>'}</tbody></table></div></details>`; })()}
    <section class="panel"><div class="table-wrap"><table class="sec-table ctry-table"><thead><tr><th></th><th>Country</th>${feats.map(([, label]) => `<th>${esc(label)}</th>`).join('')}</tr></thead><tbody>${rows || `<tr><td colspan="${feats.length + 2}" class="sec-empty">No country matches.</td></tr>`}</tbody></table></div></section>
  </main>` });
}

function termsPage(db, user, doc, message = '') {
  const d = terms.DOCS[doc];
  const done = user && terms.accepted(db, user, doc);
  return base.layout({ title: d.title, user, active: 'wallet', body: `<main class="app-shell legal-shell">${notice(message)}
    <section class="page-head"><div><div class="eyebrow">TERMS · VERSION ${esc(d.version)}</div><h1>${esc(d.title)}</h1></div></section>
    <section class="panel legal-body"><div class="panel-body">${d.sections.map(([title, h]) => `<h3>${esc(title)}</h3>${h}`).join('')}
      ${user ? (done ? '<p class="fin-ok">You accepted this version.</p>' : `<form method="post" action="/terms/money/${esc(doc)}/accept" class="fin-stack"><label class="check-inline"><input type="checkbox" name="agree" value="1" required> I have read and accept these terms.</label><button class="primary" type="submit">Accept</button></form>`) : ''}
    </div></section></main>` });
}

module.exports = { countriesPage, termsPage };
