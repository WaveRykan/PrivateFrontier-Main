// TokenBlox shared browser script: the player card pop-up (click any username), Compare,
// and Tips. Plain JavaScript, no libraries. Every value from the server is escaped.
(() => {
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[c]));
  const tokens = (cents) => { const v = Number(cents || 0) / 100; return (Number.isInteger(v) ? String(v) : v.toFixed(2).replace(/0$/, '')); };
  const signed = (cents) => (Number(cents) > 0 ? '+' : Number(cents) < 0 ? '−' : '') + tokens(Math.abs(Number(cents || 0)));
  const coin = '<span class="pf-token-icon tiny" aria-hidden="true">TB</span>';
  // A POST the server could not save answers 503 with Retry-After (nothing was kept): it is sent
  // once more after that pause (at most 5 s). Safe to repeat: the tip carries its requestKey and
  // the marker sets a state, so a second send never does anything twice.
  const postRetry = async (url, init) => {
    const res = await fetch(url, init);
    if (res.status !== 503 || !res.headers.get('retry-after')) return res;
    const wait = Math.min(5, Math.max(1, Number(res.headers.get('retry-after')) || 1));
    await new Promise((r) => setTimeout(r, wait * 1000));
    return fetch(url, init);
  };
  const icons = {
    discord: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M19.3 5.3A16.6 16.6 0 0 0 15.2 4l-.5 1a15 15 0 0 0-5.4 0l-.5-1a16.5 16.5 0 0 0-4.1 1.3C2.1 9.2 1.4 13 1.7 16.8a16.7 16.7 0 0 0 5 2.6l1.1-1.7a10.8 10.8 0 0 1-1.7-.8l.4-.3a11.9 11.9 0 0 0 11 0l.4.3c-.5.3-1.1.6-1.7.8l1.1 1.7a16.6 16.6 0 0 0 5-2.6c.4-4.4-.6-8.2-3-11.5zM8.7 14.5c-1 0-1.8-.9-1.8-2s.8-2 1.8-2 1.8.9 1.8 2-.8 2-1.8 2zm6.6 0c-1 0-1.8-.9-1.8-2s.8-2 1.8-2 1.8.9 1.8 2-.8 2-1.8 2z"/></svg>',
    roblox: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M5.2 2 2 18.8 18.8 22 22 5.2zm8.6 12.8-4.6-.9.9-4.6 4.6.9z"/></svg>',
    heart: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 21s-7.5-4.6-9.4-9.3C1.2 8.2 3.4 4.5 7 4.5c2 0 3.3 1 5 2.8 1.7-1.8 3-2.8 5-2.8 3.6 0 5.8 3.7 4.4 7.2C19.5 16.4 12 21 12 21z"/></svg>',
    trophy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0V4zM7 6H4a3 3 0 0 0 3 4M17 6h3a3 3 0 0 1-3 4"/></svg>',
    chart: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/></svg>',
    trophy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0zM17 5h3a3 3 0 0 1-3 4M7 5H4a3 3 0 0 0 3 4"/></svg>',
    target: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1"/></svg>',
    flame: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M12 22c4 0 7-2.7 7-7 0-4-3-6-4-9-1.5 2-2 3-3 3s-1-2-1-4c-3 2-6 6-6 10 0 4.3 3 7 7 7z"/></svg>',
    history: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5M12 7v5l3 2"/></svg>'
  };

  let dialog = null;
  function ensureDialog() {
    if (dialog) return dialog;
    dialog = document.createElement('dialog');
    dialog.className = 'tb-modal';
    dialog.dataset.keep = '1'; // stays when app.js swaps the page in place
    dialog.setAttribute('aria-label', 'Player statistics');
    dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });
    document.body.appendChild(dialog);
    return dialog;
  }
  function toast(text) {
    const t = document.createElement('div');
    t.className = 'tb-toast';
    t.textContent = text;
    document.body.appendChild(t);
    setTimeout(() => t.classList.add('show'), 10);
    setTimeout(() => { t.classList.remove('show'); setTimeout(() => t.remove(), 300); }, 1800);
  }
  async function getJson(url) {
    const res = await fetch(url, { headers: { accept: 'application/json' } });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.message || 'Could not load this player.');
    return data;
  }
  const avatar = (d, size) => `<span class="avatar ${size} avatar-skin-${esc(d.cosmetics?.avatar || 'default')} avatar-border-${esc(d.cosmetics?.border || 'none')}${d.avatarArt ? ' has-art' : ''}">${d.avatarArt || ''}<span>${esc(String(d.displayName || d.username || '?').slice(0, 2).toUpperCase())}</span></span>`;
  const nameClass = (d) => d.vip ? 'vip-name vip-style-' + (d.vipStyle || 'gold') : '';

  let current = null;
  async function openCard(username, period = 'all') {
    const dlg = ensureDialog();
    if (!dlg.open) { dlg.innerHTML = '<div class="tb-card tb-loading">Loading…</div>'; dlg.showModal(); }
    try {
      const d = await getJson('/api/players/' + encodeURIComponent(username) + '/card?period=' + period);
      current = d;
      renderCard(d);
    } catch (err) {
      dlg.innerHTML = `<div class="tb-card"><header class="tb-head"><div><h2>Player not found</h2><p>${esc(err.message)}</p></div><button class="tb-x" type="button" data-close aria-label="Close">×</button></header></div>`;
    }
  }

  function renderCard(d) {
    const s = d.stats, lossPct = s.matches ? Math.round((s.losses / s.matches) * 100) : 0;
    const rankChip = d.rank ? `<span class="tb-chip gold">${icons.trophy} Rank #${d.rank}</span>` : `<span class="tb-chip">Unranked${d.tier.key === 'unranked' ? ' · ' + (d.tier.placement || 0) + '/' + (d.tier.needed || 5) + ' placement' : ''}</span>`;
    const tierChip = d.rank ? `<span class="tb-chip">${esc(d.tier.rating)} rating</span>` : '';
    const links = `${d.discord ? `<button class="tb-icon discord" type="button" data-copy-discord="${esc(d.discord.id)}" title="Copy Discord ID">${icons.discord}</button>` : ''}${d.roblox ? `<a class="tb-icon roblox" href="${esc(d.roblox.profileUrl)}" target="_blank" rel="noopener" title="Roblox: ${esc(d.roblox.username)}">${icons.roblox}</a>` : ''}`;
    const actions = d.self ? `<a class="button secondary small no-card" href="/profile">Open your profile</a>`
      : `<button class="button secondary small" type="button" data-compare="${esc(d.username)}">${icons.chart} Compare</button>${window.TokenBloxTips ? `<button class="button tip small" type="button" data-tip="${esc(d.username)}">${coin} Tip</button>` : ''}`;
    const joined = d.joinedAt ? new Date(d.joinedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) : '';
    ensureDialog().innerHTML = `<div class="tb-card">
      <header class="tb-head"><div><h2>Player Statistics</h2><p>View ${esc(d.username)}'s statistics.</p></div><div class="tb-head-actions">${d.self ? '' : `<button class="tb-heart ${d.marked ? 'on' : ''}" type="button" data-mark="${esc(d.username)}" title="${d.marked ? 'Remove your private marker' : 'Mark this player privately (only you see it)'}" aria-pressed="${d.marked}">${icons.heart}</button>`}<select class="tb-period" data-period aria-label="Time period"><option value="all" ${d.period === 'all' ? 'selected' : ''}>All time</option><option value="month" ${d.period === 'month' ? 'selected' : ''}>This month</option></select><button class="tb-x" type="button" data-close aria-label="Close">×</button></div></header>
      <section class="tb-top${d.backgroundCss ? ' has-bg' : ''}">${d.backgroundCss ? '<span class="pf-bg-layer ' + esc(d.backgroundFx || '') + '" style="background:' + esc(d.backgroundCss) + '" aria-hidden="true"></span>' : ''}${avatar(d, 'xl')}<div class="tb-id"><b class="${nameClass(d)}">${esc(d.displayName)}${d.role ? `<span class="role-tag role-${esc(d.role)} small">${esc({ owner: 'Owner', mod: 'Mod', admin: 'Admin' }[d.role] || '')}</span>` : ''}</b><small>@${esc(d.username)}${d.vip ? ' · <em class="vip-badge">VIP</em>' : ''}</small><div class="tb-chips">${rankChip}${tierChip}</div><div class="tb-links">${links}</div></div><div class="tb-top-right"><div class="tb-streak">${icons.flame} Best: <b>${s.bestStreak}</b><span>|</span>Current: <b>${s.currentStreak}</b></div><div class="tb-actions">${actions}</div></div></section>
      <div class="tb-grid">
        <section class="tb-box"><header>${icons.chart}<b>Performance</b>${joined ? `<small>Joined ${esc(joined)}</small>` : ''}</header><div class="tb-two"><div><small>Win rate</small><strong class="gold">${s.winRate}%</strong></div><div><small>Total matches</small><strong>${s.matches}</strong></div></div><div class="tb-wl"><span class="w">${s.wins}W</span><small>W / L</small><span class="l">${s.losses}L</span></div><div class="tb-bar" role="img" aria-label="${s.wins} wins, ${s.losses} losses"><i style="width:${s.matches ? 100 - lossPct : 0}%"></i></div></section>
        <section class="tb-box"><header>${coin}<b>Token stats</b></header><div class="tb-two"><div><small>Total profit</small><strong class="${s.profitCents > 0 ? 'up' : s.profitCents < 0 ? 'down' : ''}">${signed(s.profitCents)}</strong></div><div><small>Total earned</small><strong>${tokens(s.earnedCents)}</strong></div></div><div class="tb-three"><div><small>Played</small><b>${coin}${tokens(s.playedCents)}</b></div><div><small>Avg / match</small><b>${coin}${tokens(s.avgEntryCents)}</b></div><div><small>Avg profit</small><b class="${s.avgProfitCents > 0 ? 'up' : s.avgProfitCents < 0 ? 'down' : ''}">${coin}${signed(s.avgProfitCents)}</b></div></div></section>
        <section class="tb-box"><header>${icons.trophy}<b>Tournament</b></header><div class="tb-rows"><div><span>Earnings</span><b>${coin}${tokens(s.tournamentEarnedCents)}</b></div><div><span>Round wins</span><b>${s.tournamentRoundWins}</b></div></div></section>
        <section class="tb-box"><header>${icons.target}<b>${d.versus ? 'You vs ' + esc(d.username) : 'Your record'}</b>${d.versus ? `<small>${d.versus.matches} match${d.versus.matches === 1 ? '' : 'es'}</small>` : ''}</header>${d.versus ? `<div class="tb-rows"><div><span>Record</span><b><em class="up">${d.versus.wins}W</em> - <em class="down">${d.versus.losses}L</em></b></div><div><span>Profit</span><b class="${d.versus.profitCents > 0 ? 'up' : d.versus.profitCents < 0 ? 'down' : ''}">${coin}${signed(d.versus.profitCents)}</b></div></div>` : `<div class="tb-rows"><div><span>Wins</span><b>${s.wins}</b></div><div><span>Losses</span><b>${s.losses}</b></div></div>`}</section>
      </div>
      <a class="tb-view no-card" href="/players/${encodeURIComponent(d.username)}#history">${icons.history} View matches <span>›</span></a>
    </div>`;
  }

  async function openCompare(username) {
    try {
      const c = await getJson('/api/players/' + encodeURIComponent(username) + '/compare');
      const rows = [
        ['Win rate', c.you.winRate, c.them.winRate, (v) => v + '%', 'higher'],
        ['Total profit', c.you.profitCents, c.them.profitCents, (v) => signed(v), 'higher', true],
        ['Total wins', c.you.wins, c.them.wins, (v) => v, 'higher'],
        ['Best streak', c.you.bestStreak, c.them.bestStreak, (v) => v, 'higher'],
        ['Current streak', c.you.currentStreak, c.them.currentStreak, (v) => v, 'higher'],
        ['Total matches', c.you.matches, c.them.matches, (v) => v, 'higher'],
        ['Rank', c.you.rank, c.them.rank, (v) => v ? '#' + v : 'Unranked', 'lower']
      ];
      const cell = (a, b, kind) => (a == null || b == null || a === b) ? '' : ((kind === 'higher' ? a > b : a < b) ? 'better' : 'worse');
      const diff = (a, b, kind, money, label) => {
        if (a == null || b == null) return '<td class="muted">—</td>';
        if (label === 'Rank') { const places = b - a; return `<td class="${places > 0 ? 'up' : places < 0 ? 'down' : ''}">${places === 0 ? '0' : (places > 0 ? '+' : '−') + Math.abs(places) + ' places'}</td>`; }
        const d = a - b;
        const shown = money ? signed(d) : (d > 0 ? '+' : d < 0 ? '−' : '') + (label === 'Win rate' ? Math.abs(Math.round(d * 10) / 10) + '%' : Math.abs(d));
        return `<td class="${d > 0 ? 'up' : d < 0 ? 'down' : ''}">${shown}</td>`;
      };
      const head = (p, label) => `<div class="tb-cmp-player">${avatar(p, 'xl')}<b class="${nameClass(p)}">${esc(p.username)}</b><small>${label} · ${p.rank ? 'Rank #' + p.rank : esc(p.tier)}</small></div>`;
      ensureDialog().innerHTML = `<div class="tb-card">
        <header class="tb-head"><div><h2>Player Comparison</h2><p>You and ${esc(c.them.username)}, all time.</p></div><div class="tb-head-actions"><button class="button ghost small" type="button" data-back="${esc(c.them.username)}">← Back</button><button class="tb-x" type="button" data-close aria-label="Close">×</button></div></header>
        <div class="tb-cmp-heads">${head(c.you, 'You')}${head(c.them, 'Them')}</div>
        <table class="tb-cmp"><thead><tr><th>Metric</th><th>You</th><th>${esc(c.them.username)}</th><th>Difference</th></tr></thead><tbody>${rows.map(([label, a, b, fmt, kind, money]) => `<tr><td>${label}</td><td class="${cell(a, b, kind)}">${fmt(a)}</td><td class="${cell(b, a, kind)}">${fmt(b)}</td>${diff(a, b, kind, money, label)}</tr>`).join('')}</tbody></table>
      </div>`;
    } catch (err) { toast(err.message); }
  }

  async function toggleMark(username, button) {
    const on = button.classList.contains('on');
    const body = new URLSearchParams({ action: on ? 'remove' : 'save', note: '' });
    const res = await postRetry('/players/' + encodeURIComponent(username) + '/marker', { method: 'POST', body, headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' } }).catch(() => null);
    if (res && !res.ok) { const data = await res.json().catch(() => ({})); if (data.popup && window.pfShowPopup) return window.pfShowPopup(data.popup); }
    if (!res || !res.ok) return toast('Could not update the marker.');
    button.classList.toggle('on', !on);
    button.setAttribute('aria-pressed', String(!on));
    toast(on ? 'Marker removed' : 'Player marked. Only you can see this.');
  }

  // Clicking a username anywhere opens the card. Ctrl/Cmd-click still opens the full page.
  document.addEventListener('click', (e) => {
    const close = e.target.closest('[data-close]');
    if (close) { dialog?.close(); return; }
    const copyDiscord = e.target.closest('[data-copy-discord]');
    if (copyDiscord) { navigator.clipboard?.writeText(copyDiscord.dataset.copyDiscord).then(() => toast('Discord ID copied'), () => toast(copyDiscord.dataset.copyDiscord)); return; }
    const cmp = e.target.closest('[data-compare]');
    if (cmp) { openCompare(cmp.dataset.compare); return; }
    const back = e.target.closest('[data-back]');
    if (back) { openCard(back.dataset.back, current?.period || 'all'); return; }
    const mark = e.target.closest('[data-mark]');
    if (mark) { toggleMark(mark.dataset.mark, mark); return; }
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const link = e.target.closest('a[href],[data-player-card]');
    if (!link || link.closest('.no-card') || link.classList.contains('no-card')) return;
    let name = link.dataset.playerCard || '';
    if (!name && link.tagName === 'A') {
      const m = (link.getAttribute('href') || '').match(/^\/players\/([A-Za-z0-9_]{3,20})$/);
      name = m ? decodeURIComponent(m[1]) : '';
    }
    if (!name) return;
    e.preventDefault();
    openCard(name);
  });
  document.addEventListener('change', (e) => {
    if (e.target.matches('[data-period]') && current) openCard(current.username, e.target.value);
  });

  // ---------- Tips (VIP only): amount -> "Are you sure?" -> Cancel / Tip ----------
  function tipShell(username, inner) {
    ensureDialog().innerHTML = `<div class="tb-card tb-tip"><header class="tb-head"><div><h2>${coin} Send Tip</h2><p>Send Tokens to <b>${esc(username)}</b></p></div><div class="tb-head-actions"><button class="button ghost small" type="button" data-back="${esc(username)}">← Back</button><button class="tb-x" type="button" data-close aria-label="Close">×</button></div></header>${inner}</div>`;
  }
  function openTip(username) {
    if (!current || !current.viewerVip) {
      tipShell(username, `<div class="vip-required"><span class="vip-crown" aria-hidden="true">♛</span><div><b>VIP membership is required to send tips.</b><small>VIP also gives you a gold username and a VIP badge.</small></div><a class="button vip small no-card" href="/shop?tab=vip">Get VIP</a></div>`);
      return;
    }
    const presets = [50, 100, 200, 500];
    tipShell(username, `<form class="tb-tip-form" data-tip-form="${esc(username)}"><div class="seg">${presets.map((c, i) => `<label class="seg-opt"><input type="radio" name="amountPreset" value="${c}" ${i === 1 ? 'checked' : ''}><span>${coin}${tokens(c)}</span></label>`).join('')}<label class="seg-opt"><input type="radio" name="amountPreset" value="custom"><span>Custom</span></label></div><label class="field" data-tip-custom hidden><span>Custom amount</span><input type="number" name="amountTokens" min="0.5" step="0.01" placeholder="e.g. 3.5"></label><p class="tb-tip-error" hidden></p><div class="tb-tip-actions"><button class="button secondary" type="button" data-close>Cancel</button><button class="button tip" type="submit">${coin} Tip</button></div></form>`);
  }
  function tipAmountCents(form) {
    const preset = form.querySelector('input[name=amountPreset]:checked')?.value;
    return preset === 'custom' ? Math.round(Number(form.amountTokens.value || 0) * 100) : Number(preset || 0);
  }
  async function confirmTip(username, cents) {
    tipShell(username, `<div class="tb-confirm"><h3>Are you sure?</h3><p>Send <b>${tokens(cents)} Token${cents === 100 ? '' : 's'}</b> to <b>@${esc(username)}</b>? Tips cannot be undone.</p><label class="check-inline tip-final"><input type="checkbox" name="acceptFinal" value="1" data-tip-final><span>I understand tips are final and can't be refunded.</span></label><p class="tb-tip-error" hidden></p><div class="tb-tip-actions"><button class="button secondary" type="button" data-close>Cancel</button><button class="button tip" type="button" data-send-tip="${esc(username)}" data-cents="${cents}">${coin} Tip</button></div></div>`);
  }
  async function sendTip(username, cents, button) {
    // Owner decision: a tip is only sent after the player ticks that tips are final.
    const final = dialog.querySelector('[data-tip-final]');
    if (!final || !final.checked) {
      const box = dialog.querySelector('.tb-tip-error');
      if (box) { box.textContent = 'Tick "I understand tips are final and can\'t be refunded" to send a tip.'; box.hidden = false; }
      final?.focus();
      return;
    }
    button.disabled = true;
    if (!button.dataset.requestKey) button.dataset.requestKey = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random()).replace(/[^a-z0-9]/gi, '');
    const body = new URLSearchParams({ username, amountPreset: 'custom', amountTokens: String(cents / 100), acceptFinal: '1', requestKey: button.dataset.requestKey });
    try {
      const res = await postRetry('/wallet/tip', { method: 'POST', body, headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' } });
      const data = await res.json().catch(() => ({}));
      if (data.popup && window.pfShowPopup) { dialog.close(); return window.pfShowPopup(data.popup); }
      if (!res.ok || !data.ok) throw new Error(data.message || 'The tip could not be sent.');
      dialog.close();
      toast(data.message || 'Tip sent');
    } catch (err) {
      button.disabled = false;
      const box = dialog.querySelector('.tb-tip-error');
      if (box) { box.textContent = err.message; box.hidden = false; }
    }
  }
  document.addEventListener('click', (e) => {
    const tip = e.target.closest('[data-tip]');
    if (tip) { openTip(tip.dataset.tip); return; }
    const send = e.target.closest('[data-send-tip]');
    if (send) sendTip(send.dataset.sendTip, Number(send.dataset.cents), send);
  });
  document.addEventListener('change', (e) => {
    if (e.target.matches('[data-tip-final]') && e.target.checked) { const box = dialog?.querySelector('.tb-tip-error'); if (box) box.hidden = true; }
    const form = e.target.closest('[data-tip-form]');
    if (form) form.querySelector('[data-tip-custom]').hidden = form.querySelector('input[name=amountPreset]:checked')?.value !== 'custom';
  });
  document.addEventListener('submit', (e) => {
    const form = e.target.closest('[data-tip-form]');
    if (!form) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    const cents = tipAmountCents(form);
    const box = form.querySelector('.tb-tip-error');
    if (!Number.isFinite(cents) || cents < 50) { box.textContent = 'The smallest tip is 0.5 Tokens.'; box.hidden = false; return; }
    confirmTip(form.dataset.tipForm, cents);
  }, true);
  window.TokenBloxTips = true;

  window.TokenBlox = Object.assign(window.TokenBlox || {}, { openCard, toast, esc, tokens, signed, coin, getJson, ensureDialog });
})();

// Tabs: a [data-tabset] holds [data-tab] buttons and [data-tab-panel] panels. Tab sets can be
// nested (the rules tabs sit inside the match room tabs); each button only switches its own set.
(() => {
  const select = (tab) => {
    const set = tab.closest('[data-tabset]');
    if (!set) return;
    const own = (el) => el.closest('[data-tabset]') === set;
    set.querySelectorAll('[data-tab]').forEach((b) => { if (!own(b)) return; const on = b === tab; b.classList.toggle('active', on); b.setAttribute('aria-selected', on ? 'true' : 'false'); });
    set.querySelectorAll('[data-tab-panel]').forEach((p) => { if (own(p)) p.hidden = p.dataset.tabPanel !== tab.dataset.tab; });
    if (set.dataset.tabset === 'hash' && history.replaceState) history.replaceState(null, '', '#' + tab.dataset.tab);
  };
  document.addEventListener('click', (e) => {
    const tab = e.target.closest('[data-tab]');
    if (tab) { e.preventDefault(); select(tab); return; }
    const jump = e.target.closest('[data-tab-jump]');
    if (jump) { const t = document.querySelector('[data-tab="' + jump.dataset.tabJump + '"]'); if (t) { e.preventDefault(); select(t); t.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); } }
  });
  // Tab sets marked data-tabset="hash" open the tab named in the address (#prizes).
  const openFromHash = () => document.querySelectorAll('[data-tabset="hash"]').forEach((set) => {
    const want = location.hash.slice(1);
    const tab = want && [...set.querySelectorAll('[data-tab]')].find((b) => b.dataset.tab === want && b.closest('[data-tabset]') === set);
    if (tab) select(tab);
  });
  openFromHash();
  document.addEventListener('pf:page', openFromHash);
})();

// Styled drop-down for every <select> on the site (add data-native to keep one native). The real
// select stays in the form (hidden from sight, not from the form), so values, validation and
// change listeners keep working. Selects added later (the player card) are styled too.
(() => {
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[c]));
  const chevron = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';
  let openOne = null;
  // In a row of controls (filter bars, inline forms) the drop-down sizes like its neighbours.
  // Read before any select is changed, so a page with many selects lays out once, not per select.
  const inRow = (sel) => { const ps = getComputedStyle(sel.parentElement); return ps.display.includes('flex') && !ps.flexDirection.startsWith('column'); };
  function enhance(sel, inline = inRow(sel)) {
    if (sel.dataset.pfReady) return;
    sel.dataset.pfReady = '1';
    const wrap = document.createElement('div');
    wrap.className = 'pf-select';
    sel.parentNode.insertBefore(wrap, sel);
    wrap.appendChild(sel);
    // The real select stays in the form but is not a Tab stop of its own (the button is).
    sel.tabIndex = -1;
    if (inline) wrap.classList.add('pf-inline');
    if (sel.classList.contains('tb-period')) wrap.classList.add('pf-compact');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pf-select-button';
    btn.setAttribute('aria-haspopup', 'listbox');
    btn.setAttribute('aria-expanded', 'false');
    const name = sel.getAttribute('aria-label') || sel.closest('label')?.querySelector('span')?.textContent || '';
    if (name) btn.setAttribute('aria-label', name.trim());
    const list = document.createElement('div');
    list.className = 'pf-select-list';
    list.setAttribute('role', 'listbox');
    list.hidden = true;
    wrap.append(btn, list);
    const label = () => { const o = sel.options[sel.selectedIndex]; btn.innerHTML = '<span>' + esc(o ? o.textContent : '') + '</span>' + chevron; btn.disabled = sel.disabled; };
    const close = () => { if (list.hidden) return; list.hidden = true; btn.setAttribute('aria-expanded', 'false'); wrap.classList.remove('open'); if (openOne === close) openOne = null; };
    close.wrap = wrap; close.list = list;
    const place = () => {
      const r = btn.getBoundingClientRect();
      const below = innerHeight - r.bottom - 12, above = r.top - 12;
      const up = below < 220 && above > below;
      list.style.left = Math.round(r.left) + 'px';
      list.style.width = Math.round(r.width) + 'px';
      list.style.maxHeight = Math.max(140, Math.min(320, up ? above : below)) + 'px';
      list.style.top = up ? '' : Math.round(r.bottom + 6) + 'px';
      list.style.bottom = up ? Math.round(innerHeight - r.top + 6) + 'px' : '';
    };
    const open = () => {
      if (openOne) openOne();
      fillOptions(sel);
      list.innerHTML = [...sel.options].filter((o) => !o.hidden).map((o) => `<button type="button" role="option" class="pf-select-option${o.selected ? ' selected' : ''}" data-index="${o.index}" aria-selected="${o.selected}"${o.disabled ? ' disabled' : ''}>${esc(o.textContent)}</button>`).join('');
      list.hidden = false;
      btn.setAttribute('aria-expanded', 'true');
      wrap.classList.add('open');
      place();
      openOne = close;
      (list.querySelector('.selected') || list.querySelector('button:not([disabled])'))?.focus({ preventScroll: true });
    };
    const choose = (index) => {
      if (sel.selectedIndex !== index) {
        sel.selectedIndex = index;
        sel.dispatchEvent(new Event('input', { bubbles: true }));
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      }
      label();
      close();
      btn.focus();
    };
    btn.addEventListener('click', () => (list.hidden ? open() : close()));
    btn.addEventListener('keydown', (e) => { if (['ArrowDown', 'ArrowUp'].includes(e.key)) { e.preventDefault(); open(); } });
    list.addEventListener('click', (e) => { const o = e.target.closest('[data-index]'); if (o && !o.disabled) choose(Number(o.dataset.index)); });
    list.addEventListener('keydown', (e) => {
      const items = [...list.querySelectorAll('button:not([disabled])')];
      const at = items.indexOf(document.activeElement);
      if (e.key === 'ArrowDown') { e.preventDefault(); items[Math.min(items.length - 1, at + 1)]?.focus(); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); items[Math.max(0, at - 1)]?.focus(); }
      else if (e.key === 'Escape' || e.key === 'Tab') { e.preventDefault(); close(); btn.focus(); }
    });
    sel.addEventListener('change', label);
    sel.addEventListener('invalid', () => wrap.classList.add('invalid'));
    sel.addEventListener('change', () => { if (sel.checkValidity()) wrap.classList.remove('invalid'); });
    new MutationObserver(label).observe(sel, { childList: true, subtree: true, attributes: true });
    label();
  }
  // Long option lists repeated on every row (Admin → Players: every item, every country) are
  // sent once per page as a <template>; a select with data-fill="<template id>" carries only its
  // current choice until it is opened. data-owned marks options the player already owns.
  function fillOptions(sel) {
    if (!sel.dataset.fill || sel.dataset.filled) return;
    const tpl = document.getElementById(sel.dataset.fill);
    if (!tpl) return;
    const keep = sel.value, owned = new Set(String(sel.dataset.owned || '').split(' ').filter(Boolean));
    sel.dataset.filled = '1';
    sel.replaceChildren(tpl.content.cloneNode(true));
    if (owned.size) sel.querySelectorAll('option').forEach((o) => { if (owned.has(o.value)) o.textContent += ' · owned'; });
    sel.value = keep;
  }
  // One set of page listeners closes whichever drop-down is open (not one set per select).
  document.addEventListener('click', (e) => { if (openOne && !openOne.wrap.contains(e.target)) openOne(); });
  addEventListener('resize', () => openOne && openOne());
  document.addEventListener('scroll', (e) => { if (openOne && !openOne.list.contains(e.target)) openOne(); }, { capture: true, passive: true });
  const hiddenInClosedDetails = (sel, opening = null) => { const closed = sel.closest('details:not([open])'); return Boolean(closed) && closed !== opening; };
  const run = (root = document, opening = null) => {
    const sels = [...root.querySelectorAll('select:not([multiple]):not([data-native]):not([size])')].filter((sel) => !sel.dataset.pfReady && !hiddenInClosedDetails(sel, opening));
    const rows = sels.map(inRow);
    sels.forEach((sel, i) => enhance(sel, rows[i]));
  };
  run();
  new MutationObserver((records) => {
    for (const r of records) for (const node of r.addedNodes) {
      if (node.nodeType !== 1) continue;
      if (node.matches?.('select')) { if (!node.multiple && !node.hasAttribute('data-native') && !hiddenInClosedDetails(node)) enhance(node); }
      else if (node.querySelector?.('select')) run(node);
    }
  }).observe(document.body, { childList: true, subtree: true });
  // Built just before a row opens (its summary is clicked), so the plain select never shows;
  // the toggle event covers rows opened another way.
  document.addEventListener('click', (e) => { const s = e.target.closest && e.target.closest('summary'); const d = s && s.parentElement; if (d instanceof HTMLDetailsElement && !d.open && s === d.querySelector(':scope > summary')) run(d, d); }, true);
  document.addEventListener('toggle', (e) => { if (e.target instanceof HTMLDetailsElement && e.target.open) run(e.target); }, true);
  window.TokenBlox = Object.assign(window.TokenBlox || {}, { enhanceSelects: run });
})();

// Tournament settings form (staff): shows the fields for the chosen format, manages the
// prize rows, fills quick splits and keeps a running total against the prize pool.
(() => {
  const init = () => document.querySelectorAll('form[data-tf]:not([data-tf-ready])').forEach((form) => {
    form.dataset.tfReady = '1';
    const format = form.querySelector('[data-tf-format]');
    const pool = form.querySelector('[data-tf-pool]');
    const rowsBox = form.querySelector('[data-tf-rows]');
    const total = form.querySelector('[data-tf-total]');
    const template = form.querySelector('[data-tf-row-template]');
    const presets = (() => { try { return JSON.parse(form.dataset.tfPresets || '{}'); } catch { return {}; } })();
    const ftLabel = form.querySelector('[data-tf-ftlabel]');
    const syncFormat = () => {
      const value = format ? format.value : '';
      form.querySelectorAll('[data-format-fields]').forEach((el) => { el.hidden = !el.dataset.formatFields.split(' ').includes(value); });
      if (ftLabel) ftLabel.textContent = ['single_elimination', 'groups_bracket'].includes(value) ? 'First to (bracket)' : 'First to';
    };
    const cents = (v) => Math.round(Number(String(v || '').replace(',', '.')) * 100) || 0;
    const fmt = (c) => { const v = c / 100; return Number.isInteger(v) ? String(v) : v.toFixed(2).replace(/0$/, ''); };
    const syncTotal = () => {
      if (!total || !rowsBox) return;
      let sum = 0;
      rowsBox.querySelectorAll('.tf-prize-row').forEach((row) => {
        const from = Number(row.querySelector('[name=prizeFrom]').value), to = Number(row.querySelector('[name=prizeTo]').value || from);
        if (from >= 1 && to >= from) sum += (to - from + 1) * cents(row.querySelector('[name=prizeAmount]').value);
      });
      const want = cents(pool?.value);
      total.textContent = 'Split: ' + fmt(sum) + ' of ' + fmt(want) + ' Tokens' + (sum === want ? ' ✓' : sum < want ? ' · ' + fmt(want - sum) + ' left' : ' · ' + fmt(sum - want) + ' too much');
      total.className = 'tf-total ' + (sum === want ? 'ok' : 'bad');
    };
    const addRow = (row) => {
      const node = template.content.firstElementChild.cloneNode(true);
      if (row) {
        node.querySelector('[name=prizeFrom]').value = row.from;
        node.querySelector('[name=prizeTo]').value = row.to;
        node.querySelector('[name=prizeAmount]').value = fmt(row.amountCents);
      } else {
        const last = [...rowsBox.querySelectorAll('[name=prizeTo]')].map((i) => Number(i.value)).filter(Boolean).pop() || 0;
        node.querySelector('[name=prizeFrom]').value = last + 1;
        node.querySelector('[name=prizeTo]').value = last + 1;
      }
      rowsBox.appendChild(node);
    };
    form.addEventListener('click', (e) => {
      if (e.target.closest('[data-tf-add]')) { addRow(); syncTotal(); }
      const remove = e.target.closest('[data-tf-remove]');
      if (remove) { remove.closest('.tf-prize-row').remove(); syncTotal(); }
      const preset = e.target.closest('[data-tf-preset]');
      if (preset && presets[preset.dataset.tfPreset]) {
        const poolCents = cents(pool?.value);
        const rows = presets[preset.dataset.tfPreset].map(([from, to, pct]) => ({ from, to, amountCents: Math.floor(poolCents * pct / 100) }));
        const used = rows.reduce((s, r) => s + (r.to - r.from + 1) * r.amountCents, 0);
        rows[0].amountCents += poolCents - used;
        rowsBox.innerHTML = '';
        rows.forEach(addRow);
        syncTotal();
      }
    });
    form.addEventListener('input', (e) => { if (e.target.closest('[data-tf-rows]') || e.target === pool) syncTotal(); });
    if (format) format.addEventListener('change', syncFormat);
    syncFormat();
    syncTotal();
  });
  init();
  document.addEventListener('pf:page', init);
})();

// ---------- Pop-ups after an action ----------
// The server adds ?popup=<key> (and optionally popupRef=/same-site/path) to a redirect when
// something needs the player's attention, for example the one-match limit. Only the keys
// below exist, so a link cannot show made-up text.
(() => {
  const POPUPS = {
    match_limit: {
      tone: 'warn', title: 'You already have a match',
      text: 'Without VIP you can have one unfinished match at a time. Finish your current match (or cancel it before it starts) and then start the next one. VIP players can play several matches at the same time.',
      actions: [['Open my match', 'ref', 'primary'], ['View VIP perks', '/vip', 'secondary']]
    },
    vip_only: {
      tone: 'info', title: 'This is a VIP perk',
      text: 'Get VIP in the Shop to unlock it, along with the other VIP perks.',
      actions: [['View VIP perks', '/vip', 'primary']]
    },
    sticker_locked: {
      tone: 'info', title: 'You do not own this sticker',
      text: 'Stickers are bought in the Shop and can only be sent in match chat.',
      actions: [['Open the Shop', '/shop?tab=stickers', 'primary']]
    },
    roblox_required: {
      tone: 'warn', title: 'Connect Roblox Account',
      text: 'Connect your Roblox account to continue.',
      actions: [['Connect', 'roblox', 'primary']]
    },
    login_required: {
      tone: 'info', title: 'Login Required',
      text: 'Log in with Discord to continue.',
      actions: [['Login with Discord', 'login', 'primary discord-login']]
    },
    bad_name: {
      tone: 'warn', title: 'That name cannot be used',
      text: 'Names with slurs, hate, sexual or other very bad words are not allowed on TokenBlox. Pick a different name.',
      actions: []
    },
    streak_shield: {
      tone: 'ok', title: 'Streak Shield ready',
      text: 'Your next loss will not break your win streak. The shield is used up automatically when you lose a match while on a streak.',
      actions: []
    }
  };
  function show(key, ref) {
  const def = POPUPS[key];
  if (!def || document.querySelector('dialog.pf-popup[open]')) return;
  const safeRef = ref && /^\/[A-Za-z0-9/_?=&.-]*$/.test(ref) && !ref.startsWith('//') ? ref : null;
  const dlg = document.createElement('dialog');
  dlg.className = 'pf-confirm pf-popup tone-' + def.tone;
  dlg.setAttribute('aria-labelledby', 'pfPopupTitle');
  const form = document.createElement('form');
  form.method = 'dialog';
  const h = document.createElement('h3'); h.id = 'pfPopupTitle'; h.textContent = def.title;
  const p = document.createElement('p'); p.textContent = def.text;
  const row = document.createElement('div'); row.className = 'pf-confirm-actions';
  const close = document.createElement('button'); close.type = 'submit'; close.className = 'secondary';
  row.appendChild(close);
  for (const [label, href, cls] of def.actions) {
    // 'login' and 'roblox' go to the existing Discord sign-in / Roblox verification and come
    // back to the page the player wanted (ref) afterwards.
    const back = safeRef || here();
    const target = href === 'ref' ? safeRef : href === 'login' ? '/auth/discord?next=' + encodeURIComponent(back) : href === 'roblox' ? '/connections/roblox?from=settings&next=' + encodeURIComponent(back) : href;
    if (!target) continue;
    const a = document.createElement('a'); a.className = 'button ' + cls; a.href = target; a.textContent = label;
    row.appendChild(a);
  }
  close.textContent = row.children.length > 1 ? 'Close' : 'OK';
  form.append(h, p, row);
  dlg.appendChild(form);
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
  dlg.addEventListener('close', () => dlg.remove());
  document.body.appendChild(dlg);
  dlg.showModal();
  }
  window.pfShowPopup = show;
  function here() { return location.pathname + location.search; }
  const fromAddress = () => {
    const params = new URLSearchParams(location.search);
    const key = params.get('popup');
    if (!key) return;
    params.delete('popup');
    const ref = params.get('popupRef');
    params.delete('popupRef');
    const rest = params.toString();
    history.replaceState(history.state, '', location.pathname + (rest ? '?' + rest : '') + location.hash);
    show(key, ref);
  };
  fromAddress();
  document.addEventListener('pf:page', fromAddress);
  // No linked Roblox account: any action (except linking Roblox, setup, support, notifications
  // and signing out) shows the pop-up right away. The server refuses these actions as well.
  {
    const free = new RegExp(document.body.dataset.robloxFree || '^$');
    window.addEventListener('submit', (e) => {
      if (document.body.dataset.needsRoblox !== '1') return;
      const f = e.target;
      if (!(f instanceof HTMLFormElement) || String(f.method).toLowerCase() !== 'post') return;
      let path = '/';
      try { path = new URL((e.submitter && e.submitter.getAttribute('formaction')) || f.getAttribute('action') || location.pathname, location.href).pathname; } catch {}
      if (free.test(path)) return;
      e.preventDefault(); e.stopImmediatePropagation();
      show('roblox_required', here());
    }, true);
    // The Connect link in the warning banner comes back to this page after verifying.
    document.addEventListener('click', (e) => {
      const a = e.target.closest('a[data-roblox-connect]');
      if (a) a.href = '/connections/roblox?from=settings&next=' + encodeURIComponent(here());
    }, true);
  }
  // Match room Copy link (Join Server box): the clipboard first, then the older copy command,
  // and if the browser blocks both, the link is shown selected so it can be copied by hand.
  document.addEventListener('click', async (e) => {
    const b = e.target.closest && e.target.closest('[data-server-copy]');
    if (!b) return;
    const box = b.closest('.mr-join'), field = box && box.querySelector('.mr-join-field'), msg = box && box.querySelector('.mr-join-msg');
    let ok = false;
    try { await navigator.clipboard.writeText(b.dataset.serverCopy); ok = true; } catch {}
    if (!ok && field) { field.hidden = false; field.focus(); field.select(); try { ok = document.execCommand('copy'); } catch {} }
    if (field) field.hidden = ok;
    if (msg) msg.textContent = ok ? 'Link copied. Paste it into your browser to open the server in Roblox.' : 'Your browser blocked copying. Press and hold (or select) the link below to copy it.';
    if (ok) { b.textContent = 'Copied'; setTimeout(() => { b.textContent = 'Copy link'; }, 1500); }
  });
  // Guests: anything that needs an account shows "Login Required" instead of leaving the page.
  // The server refuses these as well (requireUser), so this only saves a round trip.
  {
    const guest = () => document.body.dataset.guest === '1';
    document.addEventListener('click', (e) => {
      if (!guest()) return;
      const login = e.target.closest('a[data-login-link]');
      if (login) { login.href = '/auth/discord?next=' + encodeURIComponent(here()); return; }
      const el = e.target.closest('[data-login-required]');
      if (!el) return;
      e.preventDefault(); e.stopImmediatePropagation();
      let ref = here();
      try { const u = new URL(el.getAttribute('href') || '', location.href); if (u.origin === location.origin && el.getAttribute('href')) ref = u.pathname + u.search; } catch {}
      show('login_required', ref);
    }, true);
    window.addEventListener('submit', (e) => {
      if (!guest()) return;
      const f = e.target;
      if (!(f instanceof HTMLFormElement) || String(f.method).toLowerCase() !== 'post') return;
      e.preventDefault(); e.stopImmediatePropagation();
      show('login_required', here());
    }, true);
  }
})();

// ---------- Settings search (footer) ----------
// Type anything ("a", "vip", "region") to see every setting or option whose name or place
// contains it, and jump straight there.
(() => {
  let closeOpen = () => {};
  document.addEventListener('click', (e) => { if (!e.target.closest('.footer-search')) closeOpen(); });
  const init = () => {
  const input = document.getElementById('settingsSearch'), list = document.getElementById('settingsSearchList'), data = document.getElementById('settingsIndex');
  if (!input || !list || !data || input.dataset.ready) return;
  input.dataset.ready = '1';
  let index = [];
  try { index = JSON.parse(data.textContent || '[]'); } catch { index = []; }
  let active = -1;
  const close = () => { list.hidden = true; list.replaceChildren(); input.setAttribute('aria-expanded', 'false'); active = -1; };
  const mark = (text, q) => {
    const frag = document.createDocumentFragment(), lower = text.toLowerCase();
    let i = 0, at;
    while (q && (at = lower.indexOf(q, i)) !== -1) {
      frag.append(text.slice(i, at));
      const b = document.createElement('mark'); b.textContent = text.slice(at, at + q.length); frag.append(b);
      i = at + q.length;
    }
    frag.append(text.slice(i));
    return frag;
  };
  const render = () => {
    const q = input.value.trim().toLowerCase();
    if (!q) return close();
    const hits = index.filter((x) => (x.label + ' ' + x.where + ' ' + (x.words || '')).toLowerCase().includes(q))
      .sort((a, b) => (a.label.toLowerCase().indexOf(q) === -1) - (b.label.toLowerCase().indexOf(q) === -1) || a.label.localeCompare(b.label));
    list.replaceChildren();
    const head = document.createElement('div'); head.className = 'footer-search-head';
    head.textContent = hits.length ? hits.length + ' setting' + (hits.length === 1 ? '' : 's') + ' and options' : 'Nothing matches "' + input.value.trim() + '"';
    list.appendChild(head);
    hits.forEach((x, i) => {
      const a = document.createElement('a'); a.href = x.href; a.className = 'footer-search-hit' + (x.staff ? ' staff' : ''); a.setAttribute('role', 'option'); a.id = 'ssh' + i;
      const b = document.createElement('b'); b.append(mark(x.label, q));
      const small = document.createElement('small'); small.textContent = x.where;
      a.append(b, small); list.appendChild(a);
    });
    list.hidden = false; input.setAttribute('aria-expanded', 'true'); active = -1;
  };
  input.addEventListener('input', render);
  input.addEventListener('focus', () => { if (input.value.trim()) render(); });
  input.addEventListener('keydown', (e) => {
    const hits = [...list.querySelectorAll('.footer-search-hit')];
    if (e.key === 'Escape') { close(); return; }
    if (!hits.length) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      active = e.key === 'ArrowDown' ? Math.min(hits.length - 1, active + 1) : Math.max(0, active - 1);
      hits.forEach((h, i) => h.classList.toggle('active', i === active));
      hits[active].scrollIntoView({ block: 'nearest' });
      input.setAttribute('aria-activedescendant', hits[active].id);
    } else if (e.key === 'Enter') { e.preventDefault(); const go = hits[Math.max(0, active)].href; window.pfGo ? window.pfGo(go) : (location.href = go); }
  });
  closeOpen = close;
  };
  init();
  document.addEventListener('pf:page', init);
})();

// Small page behaviours that used to be inline onclick/onchange attributes. They live here so
// the site can run with a strict Content-Security-Policy (no inline event handlers).
(() => {
  document.addEventListener('click', (e) => {
    const open = e.target.closest('[data-open-dialog]');
    if (open) { document.getElementById(open.dataset.openDialog)?.showModal(); return; }
    const close = e.target.closest('[data-close-dialog]');
    if (close) { document.getElementById(close.dataset.closeDialog)?.close(); return; }
    // "Go back and try again" on the not-saved page: back in history keeps what was typed in the
    // form (and pageshow lets its buttons be pressed again); without history the link's own page.
    const back = e.target.closest('[data-history-back]');
    if (back && history.length > 1 && document.referrer && new URL(document.referrer).origin === location.origin) { e.preventDefault(); history.back(); return; }
    const ref = e.target.closest('[data-copy-ref]');
    if (ref) {
      const field = document.getElementById(ref.dataset.copyRef);
      if (field) navigator.clipboard?.writeText(location.origin + field.value).then(() => { ref.textContent = 'Copied!'; }, () => { field.select(); });
    }
  });
  // /wallet#tokens-tip (settings search, links) opens the Wallet pop-up on that tab.
  const openTokenPop = () => {
    const m = /^#tokens-(buy|tip|redeem)$/.exec(location.hash), dlg = m && document.getElementById('tokenPop');
    if (!dlg || dlg.open) return;
    dlg.showModal(); dlg.querySelector('[data-tab="' + m[1] + '"]')?.click();
  };
  openTokenPop(); document.addEventListener('pf:page', openTokenPop); window.addEventListener('hashchange', openTokenPop);
  // /wallet?buy=1 (old Buy Tokens links, and every refused purchase) opens the pop-up on Buy, with
  // the package picked and the reason shown inside it. The address is tidied up afterwards.
  const openBuy = () => {
    const q = new URLSearchParams(location.search), dlg = document.getElementById('tokenPop');
    if (q.get('buy') !== '1' || !dlg) return;
    if (!dlg.open) dlg.showModal();
    dlg.querySelector('[data-tab="buy"]')?.click();
    const pkg = q.get('package');
    if (pkg) { const r = [...dlg.querySelectorAll('input[name=packageId]')].find((x) => x.value === pkg); if (r && !r.disabled) r.checked = true; }
    const box = dlg.querySelector('.token-pop-error'), msg = q.get('msg');
    if (box && msg) { box.textContent = msg; box.hidden = false; }
    ['buy', 'package', 'msg'].forEach((k) => q.delete(k));
    try { history.replaceState(history.state, '', location.pathname + (q.toString() ? '?' + q : '') + location.hash); } catch {}
  };
  openBuy(); document.addEventListener('pf:page', openBuy);
  document.addEventListener('change', (e) => {
    const auto = e.target.closest('[data-autosubmit]');
    if (auto && auto.form) { auto.form.requestSubmit ? auto.form.requestSubmit() : auto.form.submit(); return; }
    const decision = e.target.closest('[data-decision-select]');
    if (decision && decision.form) {
      const f = decision.form, decides = ['award_creator', 'award_joiner', 'no_contest'].includes(decision.value), b = f.querySelector('[type=submit]');
      if (b) { b.className = decides ? 'danger' : 'primary'; b.textContent = decides ? 'Decide the match' : 'Apply action'; }
      if (decides) { f.dataset.confirm = 'This decides the match and moves Tokens. Both sides are notified with your reason, and the owner can see and change it.'; f.dataset.confirmTone = 'danger'; f.dataset.confirmTitle = 'Decide this match?'; }
      else delete f.dataset.confirm;
    }
  });

  // Double-submit guard: every post form carries a one-time key, so a double click or a
  // resent request runs once on the server, and its buttons pause briefly after sending.
  const newKey = () => (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(16).slice(2));
  document.addEventListener('submit', (e) => {
    const form = e.target;
    if (!(form instanceof HTMLFormElement) || String(form.method).toLowerCase() !== 'post' || e.defaultPrevented) return;
    let key = form.querySelector('input[name="_idem"]');
    if (!key) { key = document.createElement('input'); key.type = 'hidden'; key.name = '_idem'; key.value = newKey(); form.appendChild(key); }
    // Only buttons that were usable pause; a button the page sent disabled (for example a payment
    // option that is not available yet) stays disabled.
    const buttons = [...form.querySelectorAll('button[type=submit],button:not([type]),input[type=submit]')].filter((b) => !b.disabled);
    setTimeout(() => buttons.forEach((b) => { b.disabled = true; b.dataset.pfHeld = '1'; }), 0);
    setTimeout(() => buttons.forEach((b) => { if (b.dataset.pfHeld) { b.disabled = false; delete b.dataset.pfHeld; } }), 4000);
  });
  // Coming back with the Back button gives every form a fresh key.
  window.addEventListener('pageshow', (e) => {
    if (!e.persisted) return;
    document.querySelectorAll('input[name="_idem"]').forEach((i) => { i.value = newKey(); });
    document.querySelectorAll('form button[data-pf-held]').forEach((b) => { b.disabled = false; delete b.dataset.pfHeld; });
  });
})();

// ---------- Roles: show the player before giving a role ----------
// Typing a username shows that exact player (avatar, names, Roblox, profile link). "Give role"
// only works once the exact player is shown, and the form sends that player's id.
(() => {
  const init = () => {
  const input = document.querySelector('input[data-role-lookup]');
  const box = document.getElementById('roleLookup');
  if (!input || !box || input.dataset.ready) return;
  input.dataset.ready = '1';
  const form = input.form, submit = form.querySelector('[data-role-submit]'), idField = form.querySelector('input[name="userId"]');
  let timer = 0, seq = 0;
  const set = (html, userId, ok) => { box.innerHTML = html; idField.value = userId || ''; submit.disabled = !ok; };
  const empty = (text) => { const p = document.createElement('p'); p.className = 'muted'; p.textContent = text; return p.outerHTML; };
  async function lookup() {
    const q = input.value.trim().replace(/^@/, '');
    const mine = ++seq;
    if (q.length < 2) return set(empty('Type a username to see the player before you give the role.'), '', false);
    try {
      const res = await fetch('/admin/roles/lookup?q=' + encodeURIComponent(q), { headers: { accept: 'application/json' } });
      const data = await res.json();
      if (mine !== seq) return;
      if (data.exact) {
        set(data.exact.html + (data.exact.canChange ? '' : empty('This player cannot be given a role (owner or blocked).')), data.exact.id, data.exact.canChange);
        return;
      }
      const wrap = document.createElement('div');
      wrap.innerHTML = empty('No player is called @' + q + '.');
      if (data.suggestions.length) {
        const row = document.createElement('div'); row.className = 'role-lookup-suggest';
        const label = document.createElement('span'); label.textContent = 'Did you mean'; row.appendChild(label);
        for (const name of data.suggestions) { const b = document.createElement('button'); b.type = 'button'; b.className = 'ghost small'; b.textContent = '@' + name; b.dataset.name = name; row.appendChild(b); }
        wrap.appendChild(row);
      }
      set(wrap.innerHTML, '', false);
    } catch { if (mine === seq) set(empty('Could not look up that player. Try again.'), '', false); }
  }
  input.addEventListener('input', () => { clearTimeout(timer); submit.disabled = true; idField.value = ''; timer = setTimeout(lookup, 200); });
  box.addEventListener('click', (e) => { const b = e.target.closest('button[data-name]'); if (!b) return; input.value = b.dataset.name; lookup(); });
  };
  init();
  document.addEventListener('pf:page', init);
})();

// Sideways menus (the staff section bar): drag with the mouse, use the mouse wheel, or press the
// arrows at either end. The current section is scrolled into view. Touch scrolling stays native.
(() => {
  let down = null, moved = false, dragged = null;
  const updates = new Set();
  window.addEventListener('pointermove', (e) => {
    if (!down) return;
    const dx = e.clientX - down.x;
    if (!moved && Math.abs(dx) > 5) { moved = true; down.track.classList.add('is-dragging'); }
    if (moved) down.track.scrollLeft = down.left - dx;
  });
  window.addEventListener('pointerup', () => { if (!down) return; const t = down.track; dragged = moved ? t : null; down = null; setTimeout(() => t.classList.remove('is-dragging'), 0); });
  window.addEventListener('resize', () => updates.forEach((u) => (u.isConnected() ? u() : updates.delete(u))));
  const init = () => { updates.forEach((u) => { if (!u.isConnected()) updates.delete(u); }); document.querySelectorAll('[data-scroller]:not([data-ready])').forEach((box) => {
    const track = box.querySelector('[data-drag-scroll]');
    if (!track) return;
    box.dataset.ready = '1';
    const prev = box.querySelector('[data-scroll-dir="-1"]'), next = box.querySelector('[data-scroll-dir="1"]');
    const update = () => {
      const max = track.scrollWidth - track.clientWidth;
      if (prev) prev.hidden = track.scrollLeft <= 2;
      if (next) next.hidden = track.scrollLeft >= max - 2;
      box.classList.toggle('can-left', track.scrollLeft > 2);
      box.classList.toggle('can-right', track.scrollLeft < max - 2);
    };
    const step = () => Math.max(120, track.clientWidth * 0.7);
    [prev, next].forEach((b) => b && b.addEventListener('click', () => track.scrollBy({ left: Number(b.dataset.scrollDir) * step(), behavior: 'smooth' })));
    track.addEventListener('wheel', (e) => {
      if (track.scrollWidth <= track.clientWidth) return;
      const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      const atEnd = (d < 0 && track.scrollLeft <= 0) || (d > 0 && track.scrollLeft >= track.scrollWidth - track.clientWidth);
      if (atEnd) return;
      e.preventDefault();
      track.scrollLeft += d;
    }, { passive: false });
    track.addEventListener('pointerdown', (e) => { if (e.pointerType !== 'mouse' || e.button !== 0) return; down = { x: e.clientX, left: track.scrollLeft, track }; moved = false; });
    // A drag is not a click on the link under the mouse.
    track.addEventListener('click', (e) => { if (dragged === track) { e.preventDefault(); e.stopPropagation(); dragged = null; moved = false; } }, true);
    track.addEventListener('dragstart', (e) => e.preventDefault());
    track.addEventListener('scroll', update, { passive: true });
    update.isConnected = () => track.isConnected;
    updates.add(update);
    const active = track.querySelector('.active,[aria-current="page"]');
    if (active) track.scrollLeft = Math.max(0, active.offsetLeft - (track.clientWidth - active.offsetWidth) / 2);
    update();
  }); };
  init();
  // After an in-place switch it waits for the next frame (still before that frame is painted), so
  // reading the bar's size does not force a layout in the middle of the swap (performance, October 2026).
  document.addEventListener('pf:page', () => requestAnimationFrame(init));
})();

// Admin settings forms: the number fields get as many columns as divide them evenly (4, 5 or 3),
// so no row is left half empty (styles.css reads --fields).
(() => {
  const init = () => document.querySelectorAll('.economy-controls .identity-fields').forEach((grid) => {
    const n = [...grid.children].filter((el) => el.tagName === 'LABEL' && !el.classList.contains('check-inline') && !el.classList.contains('wide')).length;
    if (!n) return;
    const cols = n <= 5 ? n : [5, 4, 3].find((c) => n % c === 0) || 4;
    grid.style.setProperty('--fields', String(cols));
  });
  init();
  document.addEventListener('pf:page', init);
})();

// ---------- In-place page loads ----------
// Links and search/filter forms inside TokenBlox load the next page with fetch and swap the page
// content in place: the sidebar, background and browser tab stay, so moving around feels like
// one app instead of a new website on every click. Hovering a link loads read-only pages ahead
// (header X-PF-Prefetch, held to the same read-only list on the server, lib/prefetch.js).
// Page scripts run only when the server marked them (CSP nonce of that response) and they are
// written to clean up when the page is left (data-soft, 'pf:leave'); any other page, a new
// site version, a download, sign-in/out or anything off-site loads the normal way.
// Only TokenBlox's own scripts and files count: the server marks every page script it writes
// (data-soft, data-page or data-layout) and its stylesheet and app.js (data-pf-asset). Anything
// added on the way (Cloudflare's JavaScript Detections script, which carries the page's nonce
// and loads /cdn-cgi/... files) is left alone, so it no longer forces every click to reload.
(() => {
  if (!window.fetch || !window.DOMParser || !history.pushState || !document.body.classList.contains('app-body')) return;
  // A match room or support ticket opens in place too (its script stops its poll on 'pf:leave');
  // the files, live data and actions below them do not.
  const SKIP = /^\/(logout|auth\/|connections(\/|$)|onboarding(\/|$)|wallet\/orders\/|__preview|ref\/|support-files\/|bg\/|fonts\/|brand\/|api\/|matches\/mat_[^/]+\/|support\/sup_[^/]+\/|admin\/security\/backups|terms\/money\/)|\.(csv|json|png|jpe?g|webp|svg|pdf|zip)$/i;
  const AHEAD = /^\/(dashboard|matches|matches\/create|history|tournaments|tournaments\/trn_[a-f0-9]+|leaderboard|giveaways|referrals|shop|vip|wallet|transactions|profile|support|settings|players|players\/[A-Za-z0-9_.-]{1,40}|search|rules|terms|privacy|gift-cards|admin|admin\/(players|matches|support|tournaments|gift-cards|gift-store|platform|roles|countries|shop))$/;
  const VIEW_KEYS = new Set(['tab', 'mode', 'type', 'page', 'filter', 'sort', 'stage', 'range', 'period', 'view', 'status', 'region', 'game', 'q']);
  const MAX_AGE = 30000;
  const nonce = () => document.querySelector('script[nonce]')?.nonce || '';
  const assets = (doc) => [...doc.querySelectorAll('link[rel=stylesheet][data-pf-asset],script[src][data-pf-asset]')].map((el) => el.getAttribute('href') || el.getAttribute('src')).join('|');
  const runnable = (s) => !s.src && (!s.type || /^(text|application)\/javascript$|^module$/i.test(s.type));
  // Inline scripts that do not carry the server's nonce never run (the CSP blocks them, for
  // example anything a proxy or extension injects), and of those only the ones the server
  // marked as its page scripts count (data-soft: cleans up; data-page: needs a normal load).
  const pageScripts = (root, pageNonce) => [...root.querySelectorAll('script')].filter((s) => runnable(s) && !s.hasAttribute('data-layout') && (s.hasAttribute('data-soft') || s.hasAttribute('data-page')) && pageNonce && (s.nonce || s.getAttribute('nonce')) === pageNonce);
  let shown = location.pathname + location.search;
  const siteVersion = assets(document); // the swapped body no longer holds the app.js tag
  // A page opened the normal way whose scripts do not clean up is left the normal way too.
  let canLeave = pageScripts(document.body, nonce()).every((s) => s.hasAttribute('data-soft'));

  const bar = document.createElement('div');
  bar.className = 'pf-progress';
  bar.dataset.keep = '1';
  document.body.appendChild(bar);
  // The press itself answers at once (pressed() below: the menu entry turns current, any other
  // link dims slightly). The loading bar shows only when a page is really slow to arrive
  // (BAR_DELAY), so a normal switch never flashes it, and fades out where it is (styles.css).
  const BAR_DELAY = 450;
  let barTimer = 0, barHide = 0;
  const barStart = () => { clearTimeout(barTimer); clearTimeout(barHide); bar.classList.remove('done'); barTimer = setTimeout(() => bar.classList.add('on'), BAR_DELAY); };
  const barDone = () => { clearTimeout(barTimer); if (bar.classList.contains('on')) { bar.classList.add('done'); clearTimeout(barHide); barHide = setTimeout(() => bar.classList.remove('on', 'done'), 300); } };

  const eligible = (url) => url.origin === location.origin && !SKIP.test(url.pathname);
  const fromLink = (a) => {
    if (!a || a.target || a.hasAttribute('download') || a.hasAttribute('data-no-soft') || a.closest('[data-no-soft]')) return null;
    let url; try { url = new URL(a.href, location.href); } catch { return null; }
    if (!eligible(url)) return null;
    return url;
  };

  // Pages loaded ahead (hover), kept 30 seconds.
  const ahead = new Map();
  // A load ahead never follows a redirect (a guest's sign-in redirect would only be refused): it
  // ends unused and the click loads the page normally.
  const load = (href, prefetch, signal) => fetch(href, { credentials: 'same-origin', signal, ...(prefetch ? { redirect: 'manual' } : {}), headers: { accept: 'text/html', ...(prefetch ? { 'x-pf-prefetch': '1' } : {}) } })
    .then(async (res) => ({ ok: !prefetch || res.ok, url: res.url || href, type: res.headers.get('content-type') || '', csp: res.headers.get('content-security-policy') || '', challenge: /challenge/i.test(res.headers.get('cf-mitigated') || ''), html: await res.text() }));
  const loadAhead = (url) => {
    if (!AHEAD.test(url.pathname) || [...url.searchParams.keys()].some((k) => !VIEW_KEYS.has(k))) return;
    const hit = ahead.get(url.href);
    if (hit && Date.now() - hit.at < MAX_AGE) return;
    if (ahead.size > 20) ahead.delete(ahead.keys().next().value);
    const entry = { at: Date.now(), page: load(url.href, true).catch(() => null) };
    ahead.set(url.href, entry);
  };
  const takeAhead = (href) => {
    const hit = ahead.get(href);
    ahead.delete(href);
    return hit && Date.now() - hit.at < MAX_AGE ? hit.page.then((p) => (p && p.ok ? p : null)) : Promise.resolve(null);
  };
  let hoverTimer = 0, touchAt = 0;
  document.addEventListener('mouseover', (e) => {
    const a = e.target.closest && e.target.closest('a[href]');
    if (!a || !canLeave) return;
    clearTimeout(hoverTimer);
    // The mouse events a phone sends after a tap are not a hover: the tap already loads the page
    // (touchstart), and a second load would only fetch it twice (performance, October 2026).
    if (Date.now() - touchAt < 1000) return;
    hoverTimer = setTimeout(() => { const url = fromLink(a); if (url && url.pathname + url.search !== shown) loadAhead(url); }, 70);
  });
  document.addEventListener('mouseout', () => clearTimeout(hoverTimer));
  document.addEventListener('touchstart', (e) => { touchAt = Date.now(); const url = canLeave && fromLink(e.target.closest && e.target.closest('a[href]')); if (url) loadAhead(url); }, { passive: true });
  document.addEventListener('touchend', () => { touchAt = Date.now(); }, { passive: true });

  // Immediate response to a press. A mouse press (not the click that follows the release) already
  // starts loading a read-only page, and the pressed sidebar, phone-menu or staff-menu entry turns
  // current at once (any other link dims slightly, styles.css a.is-opening); a touch does the same
  // on the tap (a touch that starts a scroll is not a tap). If no page load follows (the pointer
  // slid off the link), everything goes back as it was.
  const MENU = 'a.nav-item, .admin-nav a';
  let marked = null;
  const unmark = () => { if (!marked) return; clearTimeout(marked.timer); marked.restore(); marked = null; };
  const pressed = (a, url) => {
    unmark();
    if (!a.matches(MENU)) {
      a.classList.add('is-opening');
      marked = { href: url.href, timer: setTimeout(unmark, 800), restore: () => a.classList.remove('is-opening') };
      return;
    }
    if (a.classList.contains('active')) return;
    const box = a.closest('.sidebar-nav, .mobile-nav-panel, .admin-nav') || a.parentElement;
    const was = [...box.querySelectorAll(MENU)].filter((x) => x.classList.contains('active'));
    was.forEach((x) => x.classList.remove('active'));
    a.classList.add('active');
    marked = { href: url.href, timer: setTimeout(unmark, 800), restore: () => { if (!a.isConnected) return; a.classList.remove('active'); was.forEach((x) => x.isConnected && x.classList.add('active')); } };
  };
  // Back to a page kept by the browser (back/forward cache) after a normal load: as it was.
  addEventListener('pageshow', (e) => { if (e.persisted) unmark(); });
  document.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'mouse' || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || !canLeave) return;
    const a = e.target.closest && e.target.closest('a[href]');
    const url = fromLink(a);
    if (!url || url.pathname + url.search === shown) return;
    clearTimeout(hoverTimer);
    loadAhead(url);
    pressed(a, url);
  }, { capture: true, passive: true });

  // A switch that a newer click overtakes is cancelled (the server stops sending it), and one that
  // takes longer than SWITCH_TIMEOUT falls back to a normal page load instead of hanging. Heavy
  // pages (not in AHEAD) get no time limit: a normal load would only make the server build them
  // twice. A page loaded ahead that has not arrived yet never holds up a newer click.
  let seq = 0, switching = null;
  const SWITCH_TIMEOUT = 15000;
  async function go(href, { push = true, scroll = 0, method = 'link' } = {}) {
    const mine = ++seq;
    if (switching) switching.abort();
    const ctl = new AbortController();
    switching = ctl;
    clearTimeout(hoverTimer);
    const fromPath = shown.split('?')[0];
    const full = (to) => { if (mine === seq) (push ? location.assign(to) : location.replace(to)); };
    if (!canLeave) return full(href);
    if (marked && marked.href === href) clearTimeout(marked.timer); else unmark();
    barStart();
    let page = null;
    let light = false;
    try { light = AHEAD.test(new URL(href, location.href).pathname); } catch {}
    const slow = light ? setTimeout(() => ctl.abort(), SWITCH_TIMEOUT) : 0;
    const stopped = new Promise((resolve) => ctl.signal.addEventListener('abort', () => resolve(null), { once: true }));
    try {
      page = method === 'link' ? await Promise.race([takeAhead(href), stopped]) : null;
      if (ctl.signal.aborted) throw new Error('aborted');
      page = page || await load(href, false, ctl.signal);
    } catch { clearTimeout(slow); if (switching === ctl) switching = null; return full(href); }
    clearTimeout(slow);
    if (switching === ctl) switching = null;
    if (mine !== seq) return;
    // A Cloudflare challenge can only be solved by a normal page load.
    if (page.challenge) return full(href);
    const url = new URL(page.url, location.href);
    // The response address never carries the link's #section; keep it (How it works cards).
    if (!url.hash) url.hash = new URL(href, location.href).hash;
    if (url.origin !== location.origin || !/text\/html/i.test(page.type)) return full(url.href);
    const doc = new DOMParser().parseFromString(page.html, 'text/html');
    const pageNonce = (/'nonce-([^']+)'/.exec(page.csp) || [])[1] || '';
    const scripts = pageScripts(doc.body, pageNonce);
    // Only pages whose scripts are the server's own (this response's nonce) and clean up after
    // themselves are swapped in; everything else, and a new site version, loads normally.
    if (!doc.body.classList.contains('app-body') || assets(doc) !== siteVersion
      || !pageNonce || scripts.some((s) => !s.hasAttribute('data-soft'))) return full(url.href);

    if (push) {
      try { history.replaceState({ ...(history.state || {}), pf: 1, pfScroll: scrollY }, ''); } catch {}
      history.pushState({ pf: 1 }, '', url.href);
    } else if (url.href !== location.href) history.replaceState({ pf: 1 }, '', url.href);
    if ('scrollRestoration' in history) history.scrollRestoration = 'manual';

    document.dispatchEvent(new CustomEvent('pf:leave'));
    document.querySelectorAll('dialog[open]').forEach((d) => d.close());
    document.querySelectorAll('details[open]').forEach((d) => { d.open = false; });
    document.title = doc.title;
    [...document.body.attributes].forEach((a) => { if (a.name === 'class' || a.name.startsWith('data-')) document.body.removeAttribute(a.name); });
    [...doc.body.attributes].forEach((a) => { if (a.name === 'class' || a.name.startsWith('data-')) document.body.setAttribute(a.name, a.value); });
    const run = nonce();
    const fresh = [...doc.body.childNodes].filter((n) => !(n.nodeType === 1 && (n.matches('.reef-layer') || (n.tagName === 'SCRIPT' && (n.src || n.hasAttribute('data-layout'))))));
    [...document.body.childNodes].forEach((n) => { if (!(n.nodeType === 1 && (n.matches('.reef-layer') || n.hasAttribute('data-keep')))) n.remove(); });
    const keepFirst = document.body.querySelector(':scope > [data-keep]');
    fresh.forEach((n) => document.body.insertBefore(document.adoptNode(n), keepFirst));
    if (marked) { clearTimeout(marked.timer); marked = null; }
    shown = url.pathname + url.search;
    canLeave = true;
    // Opening another page fades its content in once (styles.css, pf-enter). A tab, filter or
    // search on the same page (same path, other ?query) swaps in place without fading, and so does
    // a jump to a #section (the 8 px rise would leave it just off the top).
    document.documentElement.classList.remove('pf-open');
    if (method !== 'form' && url.pathname !== fromPath && !url.hash) document.querySelector('.main-wrap > main')?.classList.add('pf-enter');
    // Scripts parsed by DOMParser never run; recreate the marked ones in place.
    // (Checked before the swap: a browser hides the nonce attribute once the node is on the page.)
    scripts.forEach((old) => {
      if (!old.isConnected) return;
      const s = document.createElement('script');
      s.nonce = run;
      s.setAttribute('data-soft', '');
      s.textContent = old.textContent;
      old.replaceWith(s);
    });
    const target = url.hash && document.getElementById(decodeURIComponent(url.hash.slice(1)));
    // pushState does not update CSS :target, so the opened section is marked by hand.
    if (target) { target.classList.add('is-target'); target.scrollIntoView(); } else window.scrollTo(0, scroll || 0);
    document.dispatchEvent(new CustomEvent('pf:page'));
    // pf:page listeners may tidy the address (replaceState), so the page shown is read again.
    shown = location.pathname + location.search;
    barDone();
  }
  // A later #section link on the same page moves the browser's own :target; drop the hand mark.
  addEventListener('hashchange', () => document.querySelectorAll('.is-target').forEach((el) => el.classList.remove('is-target')));
  window.pfGo = (href) => { let url; try { url = new URL(href, location.href); } catch { return location.assign(href); } return eligible(url) ? go(url.href) : location.assign(url.href); };

  document.addEventListener('click', (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = e.target.closest && e.target.closest('a[href]');
    const url = fromLink(a);
    if (!url) return;
    // Same page, only a different #section: let the browser scroll.
    if (url.pathname + url.search === location.pathname + location.search && url.hash) return;
    e.preventDefault();
    if (!marked || marked.href !== url.href) pressed(a, url);
    go(url.href);
  });
  document.addEventListener('submit', (e) => {
    const f = e.target;
    if (e.defaultPrevented || !(f instanceof HTMLFormElement) || String(f.method).toLowerCase() !== 'get' || f.target || f.hasAttribute('data-no-soft')) return;
    let url; try { url = new URL(f.getAttribute('action') || location.pathname, location.href); } catch { return; }
    if (!eligible(url)) return;
    let data; try { data = new FormData(f, e.submitter || undefined); } catch { data = new FormData(f); }
    url.search = new URLSearchParams([...data].filter(([, v]) => typeof v === 'string')).toString();
    e.preventDefault();
    go(url.href, { method: 'form' });
  });
  addEventListener('popstate', (e) => {
    const now = location.pathname + location.search;
    if (now === shown) return;
    go(location.href, { push: false, scroll: (e.state && e.state.pfScroll) || 0, method: 'back' });
  });
})();

// Links to a section of the same page (#tip, #identity): the one the address points at is
// shown as current, like a tab.
(() => {
  const mark = () => {
    const hash = location.hash;
    document.querySelectorAll('.settings-jump a[href^="#"], .wallet-actions a[href^="#"]').forEach((a) => {
      const on = Boolean(hash) && a.getAttribute('href') === hash;
      a.classList.toggle('is-current', on);
      if (on) a.setAttribute('aria-current', 'location'); else a.removeAttribute('aria-current');
    });
  };
  mark();
  addEventListener('hashchange', mark);
  document.addEventListener('pf:page', mark);
})();

// Place picker ([data-place-picker], Admin → Gift card store): one searchable field for Global,
// regions and countries. The real value stays in the form field inside (codes separated by
// commas), so the form still works without this script and the server checks every code.
(() => {
  const setup = (box) => {
    const src = document.getElementById('placeOptions'), input = box.querySelector('.pp-value');
    if (!src || !input || box.dataset.ready) return;
    let all; try { all = JSON.parse(src.textContent); } catch { return; }
    box.dataset.ready = '1';
    const kinds = String(box.dataset.kinds || 'g,r,c').split(','), opts = all.filter((o) => kinds.includes(o.k));
    const byValue = new Map(all.map((o) => [o.v, o]));
    input.type = 'hidden';
    const chips = document.createElement('div'), search = document.createElement('input'), list = document.createElement('div');
    chips.className = 'pp-chips';
    search.type = 'search'; search.className = 'pp-search'; search.autocomplete = 'off';
    search.placeholder = 'Search countries' + (kinds.includes('r') ? ' and regions' : '');
    search.setAttribute('aria-label', input.getAttribute('aria-label') || 'Search');
    list.className = 'pp-list'; list.setAttribute('role', 'listbox'); list.hidden = true;
    box.append(chips, search, list);
    const values = () => input.value.split(',').map((x) => x.trim()).filter(Boolean);
    let shown = [], active = 0;
    const draw = () => {
      const v = values();
      chips.replaceChildren(...(v.length ? v.map((code) => {
        const o = byValue.get(code), b = document.createElement('button');
        b.type = 'button'; b.className = 'pp-chip' + (o?.k === 'r' ? ' region' : o?.k === 'g' ? ' global' : '');
        b.textContent = (o ? o.l : code) + ' ×'; b.title = 'Remove';
        b.addEventListener('click', () => { input.value = values().filter((x) => x !== code).join(', '); draw(); });
        return b;
      }) : [Object.assign(document.createElement('span'), { className: 'pp-empty', textContent: box.dataset.empty || 'None' })]));
    };
    const show = () => {
      const q = search.value.trim().toLowerCase(), have = new Set(values());
      shown = opts.filter((o) => !have.has(o.v) && (!q || o.l.toLowerCase().includes(q) || o.v.toLowerCase() === q)).slice(0, 8);
      active = 0;
      list.replaceChildren(...shown.map((o, i) => {
        const d = document.createElement('div');
        d.className = 'pp-opt' + (i === 0 ? ' active' : ''); d.setAttribute('role', 'option'); d.textContent = o.l;
        d.addEventListener('mousedown', (e) => { e.preventDefault(); pick(o); });
        return d;
      }));
      list.hidden = !shown.length || document.activeElement !== search;
    };
    // Global means every country, so it replaces the other places (and the other way round).
    const pick = (o) => {
      input.value = (o.v === 'GLOBAL' ? ['GLOBAL'] : values().filter((x) => x !== 'GLOBAL').concat(o.v)).join(', ');
      search.value = ''; draw(); show();
    };
    search.addEventListener('input', show);
    search.addEventListener('focus', show);
    search.addEventListener('blur', () => { list.hidden = true; });
    search.addEventListener('keydown', (e) => {
      if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && shown.length) {
        e.preventDefault();
        active = (active + (e.key === 'ArrowDown' ? 1 : shown.length - 1)) % shown.length;
        [...list.children].forEach((c, i) => c.classList.toggle('active', i === active));
      } else if (e.key === 'Enter' && shown.length && !list.hidden) { e.preventDefault(); pick(shown[active]); }
      else if (e.key === 'Backspace' && !search.value && values().length) { input.value = values().slice(0, -1).join(', '); draw(); }
    });
    draw();
  };
  const init = () => document.querySelectorAll('[data-place-picker]').forEach(setup);
  init(); document.addEventListener('pf:page', init);
})();

// Withdraw form: the fee and the payout, worked out the same way as the server
// (economy.withdrawalQuote: fee = fixed + percent of the amount, rounded half up, in cents).
// The payout shown is sent back and the server refuses the withdrawal if its own figure differs.
(() => {
  const usd = (c) => '$' + (c / 100).toFixed(2);
  const setup = (form) => {
    if (form.dataset.quoteReady) return; form.dataset.quoteReady = '1';
    const amount = form.querySelector('input[name="amount"]'), line = form.querySelector('[data-quote-line]'), quoted = form.querySelector('input[name="quotedPayoutCents"]');
    const fixed = Number(form.dataset.feeFixed) || 0, pct = Number(form.dataset.feePercent) || 0, wBps = Number(form.dataset.withholdingBps) || 0;
    // Bitcoin payout method: the BTC amount at the signed price on the page (lib/btc.js satsFor:
    // cents × 100,000,000 / price, rounded half up). The server refuses a different figure.
    const btcPrice = Number(form.dataset.btcPrice) || 0, satsField = form.querySelector('input[name="quotedSats"]');
    const btcOf = (cents) => { const s = Math.floor((cents * 200000000 + btcPrice) / (2 * btcPrice)); return { sats: s, text: Math.floor(s / 1e8) + '.' + String(s % 1e8).padStart(8, '0') }; };
    const update = () => {
      const cents = Math.round(Number(amount.value) * 100);
      if (!Number.isSafeInteger(cents) || cents <= 0) { quoted.value = ''; if (satsField) satsField.value = ''; form.dataset.confirm = 'Enter an amount to see the fee and what you receive.'; return; }
      const fee = Math.min(cents, fixed + Math.floor((cents * pct * 100 + 5000) / 10000));
      const withheld = Math.min(cents - fee, Math.round(cents * wBps / 10000));
      const payout = cents - fee - withheld;
      quoted.value = String(payout);
      const b = btcPrice > 0 ? btcOf(payout) : null;
      if (satsField) satsField.value = b ? String(b.sats) : '';
      const text = 'Withdraw ' + usd(cents) + ': fee ' + usd(fee) + (withheld ? ', tax withholding ' + usd(withheld) : '') + ', you receive ' + usd(payout) + (b ? ' = ' + b.text + ' BTC (Bitcoin network fee paid by TokenBlox)' : '') + '.';
      if (line) line.textContent = text;
      form.dataset.confirmTitle = 'Confirm withdrawal';
      form.dataset.confirm = text + ' The amount is reserved at once and can\'t be used in matches while it is processed.';
    };
    amount.addEventListener('input', update); update();
  };
  const init = () => document.querySelectorAll('form[data-withdraw-quote]').forEach(setup);
  init(); document.addEventListener('pf:page', init);
})();

// Session presence (lib/auth.js): a staff session stays alive only while someone is using
// TokenBlox, and dispute cases check that their owner is still there. A visible tab with mouse,
// keyboard, touch or scroll activity in the last 5 minutes tells the server every 2 minutes; a
// forgotten or hidden tab says nothing. Players are never signed out for inactivity.
(() => {
  if (document.body.dataset.signedIn !== '1') return;
  let lastInput = Date.now(), lastSent = 0;
  const INPUT_FRESH = 5 * 60000, EVERY = 2 * 60000;
  const ping = () => {
    if (document.visibilityState !== 'visible' || Date.now() - lastInput > INPUT_FRESH || Date.now() - lastSent < EVERY) return;
    lastSent = Date.now();
    fetch('/session/presence', { method: 'POST', credentials: 'same-origin', headers: { accept: 'application/json' }, keepalive: true }).catch(() => {});
  };
  const seen = () => { lastInput = Date.now(); if (Date.now() - lastSent >= EVERY) ping(); };
  for (const type of ['pointerdown', 'keydown', 'touchstart', 'wheel', 'scroll']) window.addEventListener(type, seen, { passive: true, capture: true });
  let moved = 0;
  window.addEventListener('pointermove', () => { if (Date.now() - moved > 20000) { moved = Date.now(); seen(); } }, { passive: true });
  document.addEventListener('visibilitychange', ping);
  setInterval(ping, 60000);
})();

// Form checks in the site's style instead of the browser's own bubble ("Please check this box if
// you want to proceed"). A required field that is empty shows a message under it; the message
// goes away as soon as the field is filled. A field can set its own text with data-required-msg.
(() => {
  const msgFor = (el) => el.dataset.requiredMsg || (el.type === 'checkbox' ? 'Tick this box to continue.' : el.validity.valueMissing ? 'Fill this in to continue.' : el.validationMessage);
  const holder = (el) => el.closest('label') || el;
  document.addEventListener('invalid', (e) => {
    const el = e.target;
    if (!(el instanceof HTMLElement) || !el.form) return;
    e.preventDefault();
    const at = holder(el);
    let box = at.nextElementSibling && at.nextElementSibling.classList.contains('pf-field-error') ? at.nextElementSibling : null;
    if (!box) { box = document.createElement('p'); box.className = 'pf-field-error'; box.setAttribute('role', 'alert'); at.after(box); }
    box.textContent = msgFor(el); box.hidden = false;
    at.classList.add('pf-invalid');
    const first = el.form.querySelector(':invalid');
    const styled = el.tagName === 'SELECT' && el.parentElement && el.parentElement.classList.contains('pf-select') ? el.parentElement.querySelector('.pf-select-button') : null;
    if (first === el) { try { (styled || el).focus({ preventScroll: true }); } catch {} at.scrollIntoView({ block: 'nearest' }); }
  }, true);
  const clear = (e) => {
    const el = e.target;
    if (!(el instanceof HTMLElement) || !el.form || !el.checkValidity || !el.checkValidity()) return;
    const at = holder(el), box = at.nextElementSibling;
    at.classList.remove('pf-invalid');
    if (box && box.classList.contains('pf-field-error')) box.hidden = true;
  };
  document.addEventListener('change', clear, true);
  document.addEventListener('input', clear, true);
})();

// Checkout (Wallet pop-up): the button says what is happening while the payment page opens. If
// the browser refuses the payment page, or is still on TokenBlox after a while, the options come
// back and the pop-up says what happened, so a player never wonders whether anything happened.
(() => {
  // The pay step (Choose payment method) opens after the package and the terms are picked. A
  // submit that did not come from a payment option (Enter in the form) opens the step instead.
  const choose = (form, on) => {
    const step = form.querySelector('[data-pay-choose]');
    if (!step) return;
    form.classList.toggle('is-choosing', on); step.hidden = !on;
    if (on) { markMinimums(form); step.querySelector('.pay-option:not(.is-off)')?.focus(); }
  };
  // NOWPayments' minimum per coin (data-min, cents, from the server) against the picked package's
  // price: a coin the package is under says so, and choosing it shows a short message instead of
  // starting a payment. The server checks the same again.
  const usd = (c) => '$' + (Number(c) / 100).toFixed(2);
  const below = (form, b) => { const price = Number(form.querySelector('input[name=packageId]:checked')?.dataset.price); const min = Number(b?.dataset.min); return Boolean(b && b.dataset.min && price && price < min); };
  const markMinimums = (form) => form.querySelectorAll('button[data-min]').forEach((b) => {
    const small = b.querySelector('small[data-network]'), low = below(form, b);
    b.classList.toggle('is-below', low);
    if (small) small.textContent = low ? 'Minimum about ' + usd(b.dataset.min) + ': choose a larger package' : small.dataset.network;
  });
  // Puts every option back as the page sent it (an option sent disabled stays disabled), and
  // drops the form's one-time key so the next choice is a new request, not a replay of this one.
  const reset = (form) => {
    form.querySelectorAll('button[type=submit][data-busy-label]').forEach((b) => {
      const label = b.querySelector('.pay-option-text b');
      if (b.dataset.label) (label || b).textContent = b.dataset.label;
      b.classList.remove('is-busy', 'is-loading'); b.removeAttribute('aria-busy');
      if (!b.hasAttribute('data-off')) { b.disabled = false; delete b.dataset.pfHeld; }
    });
    form.classList.remove('is-paying');
    form.querySelector('input[name="_idem"]')?.remove();
    clearTimeout(form._pfCheckoutTimer);
  };
  // The pop-up cannot see the provider's side, so it never says whether anything was paid: it
  // says what happened in this window and links to the player's orders to check before retrying.
  const fail = (form, text) => {
    reset(form);
    const box = form.querySelector('.token-pop-error');
    if (!box) return;
    const link = document.createElement('a');
    link.href = '/wallet/orders'; link.textContent = 'Check your orders';
    box.replaceChildren(text + ' ', link, ' before you try again, so you do not pay twice.');
    box.hidden = false;
  };
  document.addEventListener('click', (e) => {
    const next = e.target.closest('[data-pay-step]'), back = e.target.closest('[data-pay-back]');
    const form = (next || back)?.form;
    if (!form) return;
    if (back) { choose(form, false); form.querySelector('[data-pay-step]')?.focus(); return; }
    if (form.reportValidity()) choose(form, true);
  });
  document.addEventListener('submit', (e) => {
    const form = e.target;
    if (!(form instanceof HTMLFormElement) || !form.matches('[data-checkout]') || !form.querySelector('[data-pay-choose]')) return;
    // Enter in a field submits through the first payment option even while the step is hidden.
    if (form.classList.contains('is-choosing') && e.submitter && e.submitter.closest('[data-pay-choose]')) {
      if (!below(form, e.submitter)) return;
      e.preventDefault(); e.stopImmediatePropagation();
      const box = form.querySelector('.token-pop-error'), name = e.submitter.querySelector('.pay-option-text b')?.textContent || 'This cryptocurrency';
      if (box) { box.textContent = name + ' needs at least about ' + usd(e.submitter.dataset.min) + ' at NOWPayments (its minimum). Choose another cryptocurrency or a larger package. No payment was started.'; box.hidden = false; }
      return;
    }
    e.preventDefault(); e.stopImmediatePropagation();
    if (form.reportValidity()) choose(form, true);
  }, true);
  document.addEventListener('close', (e) => { e.target.querySelectorAll?.('form[data-checkout]').forEach((f) => choose(f, false)); }, true);
  document.addEventListener('submit', (e) => {
    const form = e.target;
    if (!(form instanceof HTMLFormElement) || !form.matches('[data-checkout]') || e.defaultPrevented) return;
    // The payment option that was pressed shows the busy text (Card, or one of the Crypto coins).
    const b = e.submitter?.matches?.('button[type=submit][data-busy-label]') ? e.submitter : form.querySelector('button[type=submit][data-busy-label]');
    const label = b && b.querySelector('.pay-option-text b');
    const box = form.querySelector('.token-pop-error');
    if (box) box.hidden = true;
    if (b) { b.dataset.label = b.dataset.label || (label || b).textContent; (label || b).textContent = b.dataset.busyLabel; b.classList.add('is-busy'); }
    // The other options wait while this one opens (one payment at a time).
    form.classList.add('is-paying');
    clearTimeout(form._pfCheckoutTimer);
    // Longer than the server's own provider calls (up to 15 s each), so a slow provider is not
    // reported as a failure while its page is still on the way.
    form._pfCheckoutTimer = setTimeout(() => fail(form, 'The payment page has not opened in this window yet, so we cannot tell whether a payment was started.'), 35000);
  });
  // The browser refused to continue to the payment page (Content Security Policy): say so at once.
  document.addEventListener('securitypolicyviolation', (e) => {
    if (!String(e.violatedDirective || '').startsWith('form-action')) return;
    document.querySelectorAll('form[data-checkout].is-paying').forEach((f) => fail(f, 'Your browser did not open the secure payment page.'));
  });
  window.addEventListener('pageshow', () => document.querySelectorAll('form[data-checkout]').forEach(reset));
})();

// Shop purchase preview: buying or gifting an item opens #buyPop (lib/v9html.js buyPopup) with
// the player's card now and with the item, For me / Gift a friend (VIP), the price, the Tokens
// left and a no-refund tick box. The server checks everything again; this only shows it first.
(() => {
  const tokens = (c) => { const n = Number(c || 0) / 100; return Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0$/, ''); };
  const coin = '<span class="pf-token-icon tiny" aria-hidden="true">TB</span>';
  const field = (f, name) => f.querySelector('[name="' + name + '"]');
  const update = (f) => {
    const gift = f.querySelector('input[name=buyFor][value=gift]').checked;
    const kind = f.dataset.itemKind, price = Number(f.dataset.itemPrice || 0), balance = Number(f.dataset.balance || 0);
    f.action = gift ? '/shop/gift' : kind === 'sticker' ? '/shop/sticker' : '/shop/buy';
    const box = f.querySelector('.buy-pop-gift'), name = field(f, 'username');
    box.hidden = !gift; name.required = gift;
    // A gift shows the item on its own (it is not going on your card).
    const dlg = f.closest('dialog');
    dlg.classList.toggle('single', kind === 'sticker' || gift);
    dlg.querySelector('.buy-pop-after figcaption').textContent = kind === 'sticker' || gift ? 'Preview' : 'With this item';
    const payCash = field(f, 'payWith')?.value === 'cash';
    const short = !payCash && balance < price;
    f.querySelector('.buy-pop-short').hidden = !short;
    f.querySelector('dd[data-left]').innerHTML = f.dataset.hide === '1' ? '••••' : payCash ? 'Paid with Real Money' : short ? '<span class="buy-pop-neg">' + coin + tokens(balance - price) + '</span>' : coin + tokens(balance - price);
    const go = f.querySelector('.buy-pop-go');
    go.innerHTML = (gift ? 'Send gift · ' : 'Buy · ') + coin + tokens(price);
    go.disabled = short;
  };
  const open = (card, gift) => {
    const dlg = document.getElementById('buyPop');
    if (!dlg || !card) return false;
    const d = card.dataset, f = dlg.querySelector('form');
    f.dataset.itemKind = d.buyKind; f.dataset.itemPrice = d.buyPrice;
    field(f, 'priceCents').value = d.buyPrice;
    field(f, 'type').value = d.buyKind === 'sticker' ? '' : d.buyKind;
    field(f, 'itemId').value = d.buyId; field(f, 'stickerId').value = d.buyId; field(f, 'kind').value = d.buyKind;
    dlg.querySelector('#buyPopTitle').textContent = d.buyName;
    const r = dlg.querySelector('.buy-pop-rarity'); r.textContent = d.buyRarity; r.className = 'buy-pop-rarity rarity-' + d.buyRc;
    dlg.style.setProperty('--buy-rc', getComputedStyle(r).getPropertyValue('--rc') || '#00e5ff');
    const tpl = card.querySelector('template.buy-after');
    dlg.querySelector('[data-after]').replaceChildren(tpl ? tpl.content.cloneNode(true) : '');
    dlg.querySelector('dd[data-price]').innerHTML = coin + tokens(d.buyPrice) + (d.buyFull ? ' <s>' + tokens(d.buyFull) + '</s>' : '');
    const giftOpt = f.querySelector('input[name=buyFor][value=gift]');
    f.querySelector('input[name=buyFor][value=' + (gift && !giftOpt.disabled ? 'gift' : 'me') + ']').checked = true;
    field(f, 'ackNoRefund').checked = false;
    f.querySelectorAll('.pf-field-error').forEach((b) => { b.hidden = true; });
    f.querySelectorAll('.pf-invalid').forEach((b) => b.classList.remove('pf-invalid'));
    update(f);
    if (!dlg.open) dlg.showModal();
    if (gift && !giftOpt.disabled) field(f, 'username').focus();
    return true;
  };
  // The item's own Buy button (its form) and the Gift button open the preview instead.
  document.addEventListener('submit', (e) => {
    const f = e.target;
    if (!(f instanceof HTMLFormElement) || !f.matches('form[data-buy-preview]')) return;
    if (open(f.closest('[data-buy-card]'), false)) { e.preventDefault(); e.stopImmediatePropagation(); }
  }, true);
  document.addEventListener('click', (e) => {
    const s = e.target.closest('.gift-pop > summary');
    if (s && open(s.closest('[data-buy-card]'), true)) { e.preventDefault(); return; }
    const get = e.target.closest('#buyPop [data-open-dialog]');
    if (get) document.getElementById('buyPop')?.close();
  }, true);
  document.addEventListener('change', (e) => { const f = e.target.closest && e.target.closest('#buyPop form'); if (f) update(f); });
  document.addEventListener('click', (e) => { const dlg = e.target; if (dlg instanceof HTMLDialogElement && dlg.id === 'buyPop') dlg.close(); });
})();

// Gift cards: on a phone the categories are one sideways row; keep the selected one in view.
(() => {
  const show = () => {
    const row = document.querySelector('.gc-cats'), on = row && row.querySelector('.gc-catlink.active');
    if (!on || row.scrollWidth <= row.clientWidth) return;
    row.scrollLeft = Math.max(0, on.offsetLeft - (row.clientWidth - on.offsetWidth) / 2);
  };
  show();
  document.addEventListener('pf:page', show);
})();

// Rotating tips (Support page, [data-tips]): one tip at a time, the next one every 7 seconds.
// The arrows and dots move by hand; hovering or focusing the box pauses it, and it stops
// when the page changes.
(() => {
  const start = () => {
    document.querySelectorAll('[data-tips]:not([data-tips-on])').forEach((box) => {
      box.dataset.tipsOn = '1';
      const tips = [...box.querySelectorAll('.sp-tip')], dots = [...box.querySelectorAll('[data-tip-dot]')];
      if (tips.length < 2) return;
      let at = 0, paused = false;
      const show = (i) => {
        at = (i + tips.length) % tips.length;
        tips.forEach((t, n) => { t.hidden = n !== at; t.classList.toggle('on', n === at); });
        dots.forEach((d, n) => { d.classList.toggle('on', n === at); d.setAttribute('aria-current', n === at ? 'true' : 'false'); });
      };
      box.addEventListener('click', (e) => {
        const d = e.target.closest('[data-tip-dot]');
        if (d) return show(Number(d.dataset.tipDot));
        if (e.target.closest('[data-tip-next]')) show(at + 1);
        else if (e.target.closest('[data-tip-prev]')) show(at - 1);
      });
      box.addEventListener('mouseenter', () => { paused = true; });
      box.addEventListener('mouseleave', () => { paused = false; });
      box.addEventListener('focusin', () => { paused = true; });
      box.addEventListener('focusout', () => { paused = false; });
      const timer = setInterval(() => { if (!paused && document.visibilityState === 'visible' && box.isConnected) show(at + 1); if (!box.isConnected) clearInterval(timer); }, 7000);
      document.addEventListener('pf:leave', () => clearInterval(timer), { once: true });
    });
  };
  start();
  document.addEventListener('pf:page', start);
})();

// Parts of a page loaded only when they are opened (Admin → Players: a row's management tools).
// A <details> holding [data-load-on-open="<url>"] fetches that HTML when it opens (from the press
// on its summary, so it starts as early as possible) and puts it in place of the placeholder. If
// loading fails, the placeholder's link opens the page with that part already rendered.
(() => {
  // Without this script (or if loading fails) the placeholder shows its link instead.
  document.documentElement.classList.add('pf-lazy-on');
  const load = (box) => {
    if (!box || box.dataset.loading) return;
    box.dataset.loading = '1';
    fetch(box.dataset.loadOnOpen, { credentials: 'same-origin', headers: { Accept: 'text/html' } })
      .then((r) => (r.ok && !r.redirected && /text\/html/.test(r.headers.get('content-type') || '') ? r.text() : Promise.reject(new Error('not loaded'))))
      .then((html) => {
        if (!box.isConnected) return;
        const t = document.createElement('template');
        t.innerHTML = html;
        box.replaceWith(t.content);
      })
      .catch(() => { delete box.dataset.loading; box.classList.add('load-failed'); });
  };
  const boxIn = (d) => d.querySelector(':scope > [data-load-on-open]');
  // With a mouse, resting on a closed row for 80 ms starts loading it, so the network wait is
  // over by the time it is clicked (only the rows actually hovered are loaded, each once).
  let hoverTimer = 0;
  document.addEventListener('pointerover', (e) => {
    if (e.pointerType !== 'mouse') return;
    const s = e.target.closest && e.target.closest('summary'); const d = s && s.parentElement;
    clearTimeout(hoverTimer);
    if (d instanceof HTMLDetailsElement && !d.open && boxIn(d)) hoverTimer = setTimeout(() => load(boxIn(d)), 80);
  });
  document.addEventListener('pointerdown', (e) => { const s = e.target.closest && e.target.closest('summary'); const d = s && s.parentElement; if (d instanceof HTMLDetailsElement && !d.open && s === d.querySelector(':scope > summary')) load(boxIn(d)); }, true);
  document.addEventListener('toggle', (e) => { if (e.target instanceof HTMLDetailsElement && e.target.open) load(boxIn(e.target)); }, true);
})();

// Animated effects that are off screen (performance, October 2026): the item previews in
// Admin → Shop, VIP names, Legendary/Mythical title shines, animated avatars and role tags keep
// the page busy while nobody can see them. One observer pauses those more than 200 px off screen
// (also inside a scrolling box). When one comes back, each of its animations gets its own start
// time back, so it shows exactly the frame it would have shown had it never paused, in step with
// every other shine. Anything on screen is never touched. With reduced motion the stylesheet
// already stops them, so nothing is done.
(() => {
  if (!window.IntersectionObserver || !window.CSSAnimation || !Element.prototype.getAnimations || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const SEL = '.sa-item,.vip-name,.pf-title[class*="fx-"],.avatar,.role-tag-wrap,.role-tag', NEAR = 200;
  const startedAt = new WeakMap(), paused = new Set(), scrolled = new WeakMap();
  const anims = (els) => els.map((el) => [el, el.getAnimations({ subtree: true }).filter((a) => a instanceof CSSAnimation)]);
  // An animation that has only just been created gets its start time on the next frame.
  const hold = (el, a) => { if (!paused.has(el) || a.playState !== 'running' || startedAt.has(a)) return; if (a.startTime === null) return void a.ready.then(() => hold(el, a), () => {}); startedAt.set(a, a.startTime); a.pause(); };
  const pause = (els) => { els.forEach((el) => paused.add(el)); anims(els).forEach(([el, list]) => list.forEach((a) => hold(el, a))); };
  const resume = (els) => { els.forEach((el) => paused.delete(el)); anims(els).forEach(([, list]) => list.forEach((a) => { const t = startedAt.get(a); if (t === undefined) return; startedAt.delete(a); if (a.playState === 'paused') a.startTime = t; })); };
  const wake = () => {
    const near = [...paused].filter((el) => { if (!el.isConnected) { paused.delete(el); return false; } const r = el.getBoundingClientRect(); return (r.width || r.height) && r.bottom > -NEAR && r.top < innerHeight + NEAR && r.right > -NEAR && r.left < innerWidth + NEAR; });
    if (!near.length) return;
    resume(near);
    near.forEach((el) => { io.unobserve(el); io.observe(el); });
  };
  const io = new IntersectionObserver((entries) => {
    const on = [], off = [];
    entries.forEach((e) => { if (!e.target.isConnected) return; if (e.isIntersecting) { if (paused.has(e.target)) on.push(e.target); } else if (!paused.has(e.target) && (e.boundingClientRect.width || e.boundingClientRect.height)) off.push(e.target); });
    if (on.length) resume(on);
    if (off.length) pause(off);
  // No scrollMargin: with it Chromium reported effects far off screen inside a clipped box (a staff
  // list row) as on screen, so their glow kept the page busy. Inside a scrolling box an effect is
  // still paused once scrolled out of the box's view and resumed as it comes back.
  }, { rootMargin: NEAR + 'px' });
  // A jump further than the margin (a #section link, the scrollbar) is caught before that frame is
  // painted; the observer then looks at those effects again.
  document.addEventListener('scroll', (e) => {
    if (!paused.size) return;
    const box = e.target === document ? document.scrollingElement : e.target;
    if (!box || box.nodeType !== 1) return;
    const was = scrolled.get(box), x = box.scrollLeft, y = box.scrollTop;
    scrolled.set(box, [x, y]);
    if (was && Math.abs(x - was[0]) < NEAR && Math.abs(y - was[1]) < NEAR) return;
    wake();
  }, { capture: true, passive: true });
  // The page changing size without a scroll (content above collapses, the window is resized) is
  // also caught before the next frame is painted (resize observers run after layout, before paint).
  const ro = window.ResizeObserver ? new ResizeObserver(() => { if (paused.size) wake(); }) : null;
  const watch = () => { if (!ro) return; ro.disconnect(); ro.observe(document.documentElement); document.querySelectorAll('main').forEach((m) => ro.observe(m)); };
  const init = () => document.querySelectorAll(SEL).forEach((el) => { if (!el.parentElement || !el.parentElement.closest(SEL)) io.observe(el); });
  init(); watch();
  document.addEventListener('pf:page', () => { init(); watch(); });
  document.addEventListener('pf:leave', () => { io.disconnect(); paused.clear(); });
})();

// Match room (lib/v9html.js matchPage): the chat dock and the opponent-join sound.
// - The chat is docked on the right and open when a room opens. [data-chat-toggle] buttons inside
//   [data-chat-dock="<match id>"] collapse and reopen it (`chat-collapsed` on the dock's room); the
//   choice holds for that match in this tab (sessionStorage), so a refresh keeps it and the next
//   match opens with the chat open again.
// - window.pfJoinSound() plays a short two-note chime (about 0.35 s). Browsers allow sound only after
//   the person used the page, so the sound is prepared on their first press or key in a match room
//   and is otherwise silent: it never asks for anything and never throws. In-place page loads keep
//   it ready, because the page itself stays.
// - window.pfNewJoin(room, events) tells the live poll whether a join arrived that the page has not
//   shown yet. The server marks the room with data-join-sound (the match's players only) and lists
//   the joins it rendered in data-join-seen, so a refresh or a page opened later never plays it.
(() => {
  const key = (room) => 'mrChat:' + (room.getAttribute('data-chat-dock') || '');
  const closedFor = (room) => { try { return sessionStorage.getItem(key(room)) === 'closed'; } catch { return false; } };
  const show = (room, closed) => {
    room.classList.toggle('chat-collapsed', closed);
    if (!closed) room.classList.remove('chat-unread'); // set by the live poll while collapsed
    room.querySelectorAll('[data-chat-toggle]').forEach((b) => b.setAttribute('aria-expanded', String(!closed)));
  };
  const apply = () => document.querySelectorAll('[data-chat-dock]').forEach((room) => show(room, closedFor(room)));
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-chat-toggle]'), room = b && b.closest('[data-chat-dock]');
    if (!room) return;
    const closed = !room.classList.contains('chat-collapsed');
    try { sessionStorage.setItem(key(room), closed ? 'closed' : 'open'); } catch {}
    show(room, closed);
    // Reopened: the newest messages are in view, as when the room opened.
    const feed = !closed && room.querySelector('#matchFeed');
    if (feed) feed.scrollTop = feed.scrollHeight;
  });
  apply();
  document.addEventListener('pf:page', apply);

  // The audio engine is woken only to prime it and to play the chime, and put to sleep again
  // right after (an engine left running keeps an audio thread busy for the whole visit). Waking it
  // later needs no new press: the page was already used.
  let ctx = null, nap = 0;
  // Safari (GestureEvent exists only there, iPhone included) may refuse to wake a sound player
  // outside a tap, so there it stays awake once prepared, as before; other browsers let it sleep.
  const mayNap = typeof window.GestureEvent !== 'function';
  const sleep = (ms) => { clearTimeout(nap); if (!mayNap) return; nap = setTimeout(() => { if (ctx && ctx.state === 'running') ctx.suspend().catch(() => {}); }, ms); };
  const prime = () => {
    if (ctx || !document.querySelector('[data-join-sound]')) return;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    try { ctx = new AC(); if (ctx.state === 'suspended') ctx.resume().then(() => sleep(300)).catch(() => {}); else sleep(300); } catch { ctx = null; }
  };
  ['pointerdown', 'keydown'].forEach((t) => document.addEventListener(t, prime, { capture: true, passive: true }));
  document.addEventListener('pf:leave', () => sleep(0));
  const chime = () => {
    const t = ctx.currentTime, gain = ctx.createGain();
    gain.connect(ctx.destination);
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(0.16, t + 0.02);
    gain.gain.setValueAtTime(0.16, t + 0.26);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.35);
    [[659.25, 0, 0.17], [987.77, 0.15, 0.35]].forEach(([hz, from, to]) => {
      const o = ctx.createOscillator();
      o.type = 'sine'; o.frequency.value = hz; o.connect(gain);
      o.start(t + from); o.stop(t + to);
    });
    sleep(600);
  };
  window.pfJoinSound = () => {
    if (!ctx || ctx.state === 'closed') return false;
    try {
      if (ctx.state === 'running') { chime(); return true; }
      if (navigator.userActivation && !navigator.userActivation.hasBeenActive) return false;
      ctx.resume().then(chime).catch(() => {});
      return true;
    } catch { return false; }
  };
  window.pfNewJoin = (room, events) => {
    if (!room || !room.hasAttribute('data-join-sound')) return false;
    const seen = new Set(String(room.getAttribute('data-join-seen') || '').split(' ').filter(Boolean));
    const fresh = (Array.isArray(events) ? events : []).filter((e) => e && e.type === 'joined' && e.id && !seen.has(String(e.id)));
    if (!fresh.length) return false;
    fresh.forEach((e) => seen.add(String(e.id)));
    room.setAttribute('data-join-seen', [...seen].join(' '));
    return true;
  };
})();
