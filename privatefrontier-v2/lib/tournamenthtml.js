// Tournament pages: the detail page (Overview / Prizes / Groups & Bracket / Staff), the
// bracket drawing and the settings form staff use to create or edit a tournament.
const { CSP_MARK, jsonForScript } = require('./csp');
const tournamentEngine = require('./tournaments');
const { money, matchPlayerIds, enabledGames, gameName } = require('./store');

const base = () => require('./html');
const esc = (v) => base().esc(v);
const tokens = (cents) => { const v = Number(cents || 0) / 100; return Number.isInteger(v) ? String(v) : v.toFixed(2).replace(/0$/, ''); };
const svg = (d, cls = '') => `<svg${cls ? ` class="${cls}"` : ''} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const ICONS = {
  back: svg('<path d="M19 12H5M12 19l-7-7 7-7"/>'),
  users: svg('<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8"/>'),
  pad: svg('<rect x="2" y="6" width="20" height="12" rx="4"/><path d="M6 12h4M8 10v4M15 11h.01M18 13h.01"/>'),
  calendar: svg('<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>'),
  trophy: svg('<path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0zM17 5h3a3 3 0 0 1-3 4M7 5H4a3 3 0 0 0 3 4"/>'),
  info: svg('<circle cx="12" cy="12" r="9"/><path d="M12 16v-4M12 8h.01"/>'),
  search: svg('<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>'),
  medal: (tone) => `<svg class="td-medal ${tone}" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 2h4l2 6H9zM13 2h4l-4 6h-2z" fill="currentColor" opacity=".55"/><circle cx="12" cy="15" r="6" fill="currentColor"/><circle cx="12" cy="15" r="3.6" fill="none" stroke="rgba(0,0,0,.35)" stroke-width="1.4"/></svg>`
};

const PRE_START = ['open', 'full', 'checkin'];

function statusInfo(t) {
  if (t.status === 'completed') return ['Completed', 'done'];
  if (t.status === 'cancelled') return ['Cancelled', 'off'];
  if (t.status === 'running') {
    if (t.pausedAt) return ['Paused', 'warn'];
    if (t.format === 'groups_bracket') return [t.phase === 'groups' ? 'Live · Group stage' : 'Live · Playoffs', 'live'];
    return ['Live', 'live'];
  }
  if (t.status === 'checkin') return ['Check-in open', 'warn'];
  return [t.status === 'full' || t.entrants.length >= t.maxEntrants ? 'Registration full' : 'Registration open', 'open'];
}

// Our own explanation of every format, shown on the Overview tab.
function formatInfo(t) {
  const per = Number(t.groupSize || 4), adv = Number(t.advancePerGroup || 2);
  const ftG = t.firstToGroupsLabel || t.firstToLabel || String(t.firstTo || 5), ftB = t.firstToLabel || String(t.firstTo || 5);
  switch (t.format) {
    case 'groups_bracket': return {
      title: 'Groups → Bracket', intro: 'A group stage first, then a knockout bracket for the best players in every group.',
      steps: [
        ['Groups are drawn', `When the tournament starts, players are split into groups of about ${per}, spread by seed so every group is balanced.`],
        ['Everyone plays everyone', `In your group you play each player once (first to ${ftG}). With an odd number of players, one player rests each round. The table updates after every result.`],
        ['The best go through', `The top ${adv} of every group reach the bracket. Ties on points and wins are broken by the match the two players played.`],
        ['Knockout bracket', `Group winners are seeded first and players from the same group are placed apart, so they cannot meet again early. Single elimination (first to ${ftB}): lose and you are out.`]
      ]
    };
    case 'double_elimination': return {
      title: 'Double Elimination', intro: 'You are only out after your second loss.',
      steps: [['Unbeaten side', 'Everyone starts on the unbeaten side and plays by seed.'], ['One loss', 'Your first loss moves you to the one-loss side, where you keep playing.'], ['Second loss', 'A second loss ends your run.'], ['The final', 'The last players standing meet until one has fewer than two losses.']]
    };
    case 'round_robin': return {
      title: 'Round Robin', intro: 'Everyone plays everyone once. The table decides the winner.',
      steps: [['Fixed schedule', 'All rounds are created when the tournament starts. With an odd number of players, one player rests each round.'], ['Points', `${Number(t.pointsPerWin ?? 3)} points for a win, ${Number(t.pointsPerLoss ?? 0)} for a loss.`], ['Final table', 'Most points wins. Ties are broken by wins, then fewer losses.']]
    };
    case 'swiss': return {
      title: 'Swiss', intro: `${Number(t.swissRounds || 4)} rounds against players with a similar record.`,
      steps: [['Paired by record', 'Each round pairs players with the same number of wins, avoiding repeat opponents where possible.'], ['Odd numbers', 'With an odd number of players, one player gets a free win each round (never the same player twice if it can be avoided).'], ['Final table', 'After the last round the table decides the places.']]
    };
    case 'most_wins': case 'points_race': return {
      title: t.format === 'most_wins' ? 'Most Wins' : 'Points Race', intro: 'An open match window: queue as often as you like until it closes.',
      steps: [['Find an opponent', 'Press Find opponent on this page. You are matched with the next free player in the queue.'], ['Fair play limits', `You can play the same opponent at most ${Number(t.maxOpponentRepeats || 2)} times, with ${Number(t.repeatCooldownMinutes || 0)} minutes between games.`], ['Final table', t.format === 'most_wins' ? 'Most wins when the window closes takes 1st place.' : `${Number(t.pointsPerWin ?? 3)} points per win and ${Number(t.pointsPerLoss ?? 0)} per loss. Most points wins.`]]
    };
    default: return {
      title: 'Single Elimination', intro: 'A knockout bracket: lose once and you are out.',
      steps: [['Seeded bracket', 'Players are placed by seed so the top seeds meet as late as possible.'], ['Byes', 'If the number of players is not a power of two, the top seeds wait in the first round. ' + (Number(t.lateJoinMinutes) ? 'For ' + Number(t.lateJoinMinutes) + ' minutes after the start a new player can join and take a waiting player\'s slot; their match starts right away. After that, waiting players go through.' : 'Waiting players go through to round 2.')], ['Win and advance', `Each match is first to ${ftB}. The winner moves to the next round; the loser is out.`], ['Places', 'The final decides 1st and 2nd. Players who lose in the same round share that place (for example 3rd-4th).']]
    };
  }
}

function entrantLink(db, t, entrantId) {
  const name = tournamentEngine.entrantName(db, t, entrantId);
  const entrant = tournamentEngine.entrantRecord(t, entrantId);
  if (entrant?.type === 'user') return `<a href="/players/${encodeURIComponent(name)}" data-player-card="${esc(name)}">${esc(name)}</a>`;
  return esc(name);
}

// ---------- Bracket drawing ----------
function nodeBox(db, t, node, user) {
  const side = (id, isBye) => {
    if (isBye) return '<div class="td-slot bye"><span class="td-av">–</span><b>Bye</b></div>';
    if (!id) return '<div class="td-slot tbd"><span class="td-av">?</span><b>TBD</b></div>';
    const name = tournamentEngine.entrantName(db, t, id);
    const won = node?.winnerEntrantId === id && node.status !== 'bye';
    const lost = node?.loserEntrantId === id;
    const mine = Boolean(user) && tournamentEngine.entrantPlayerIds(db, t, id).includes(user.id);
    return `<div class="td-slot${won ? ' won' : ''}${lost ? ' lost' : ''}${mine ? ' mine' : ''}" data-name="${esc(name.toLowerCase())}"><span class="td-av">${esc(name.slice(0, 1).toUpperCase())}</span><b>${esc(name)}</b>${won ? `<i class="td-win" title="Winner">${ICONS.trophy}</i>` : ''}</div>`;
  };
  if (!node) return `<div class="td-node td-node-empty">${side(null)}${side(null)}</div>`;
  const bye = node.status === 'bye';
  const a = node.byeSide === 'A' ? null : node.entrantAId, b = node.byeSide === 'A' ? node.entrantAId : node.entrantBId;
  const cls = ['td-node', node.status, node.winnerEntrantId && !bye ? 'decided' : '', node.matchId && !node.winnerEntrantId ? 'live' : ''].filter(Boolean).join(' ');
  const inner = side(a, bye && node.byeSide === 'A') + side(b, bye && node.byeSide !== 'A');
  return node.matchId ? `<a class="${cls}" href="/matches/${esc(node.matchId)}" title="Open match">${inner}</a>` : `<div class="${cls}">${inner}</div>`;
}

// Predicted bracket size before the knockout exists, so the page can show empty boxes.
function plannedBracketSize(t) {
  const first = tournamentEngine.eliminationStages(t).find((stage) => stage.bracketSize);
  if (first) return Number(first.bracketSize);
  let players = Math.max(2, t.entrants.filter((e) => !['withdrawn', 'no_show', 'disqualified'].includes(String(e.status))).length || t.maxEntrants);
  if (t.format === 'groups_bracket') {
    const groups = t.groups?.length || Math.max(1, Math.ceil(players / Number(t.groupSize || 4)));
    players = Math.max(2, groups * Number(t.advancePerGroup || 2));
  }
  return 2 ** Math.ceil(Math.log2(players));
}

function treeBracket(db, t, user) {
  const size = Math.min(128, plannedBracketSize(t));
  const rounds = Math.max(1, Math.round(Math.log2(size)));
  const stages = tournamentEngine.eliminationStages(t).filter((stage) => stage.bracketRound);
  const W = 208, C = 46, H = 76, G = 14, HEAD = 44;
  const centers = [];
  let html = '', paths = '';
  for (let r = 1; r <= rounds; r++) {
    const count = size / 2 ** r;
    const stage = stages.find((s) => Number(s.bracketRound) === r);
    const x = (r - 1) * (W + C);
    centers[r] = [];
    html += `<div class="td-col-head" style="left:${x}px;width:${W}px">${esc(tournamentEngine.roundLabel(r, rounds))}</div>`;
    for (let j = 0; j < count; j++) {
      const cy = r === 1 ? HEAD + j * (H + G) + H / 2 : (centers[r - 1][2 * j] + centers[r - 1][2 * j + 1]) / 2;
      centers[r][j] = cy;
      const node = stage ? stage.matches.find((n) => Number(n.slot) === j) || stage.matches[j] : null;
      html += `<div class="td-pos" style="left:${x}px;top:${Math.round(cy - H / 2)}px;width:${W}px;height:${H}px">${nodeBox(db, t, node, user)}</div>`;
      if (r > 1) {
        for (const child of [2 * j, 2 * j + 1]) {
          const y1 = centers[r - 1][child], x1 = x - C, mid = x - C / 2;
          paths += `<path d="M${x1} ${y1}H${mid}V${cy}H${x}"/>`;
        }
      }
    }
  }
  const width = rounds * W + (rounds - 1) * C, height = HEAD + (size / 2) * (H + G) - G;
  return `<div class="td-bracket-scroll"><div class="td-bracket" style="width:${width}px;height:${height}px"><svg class="td-lines" width="${width}" height="${height}" aria-hidden="true">${paths}</svg>${html}</div></div>`;
}

// Double elimination and the round-based formats: one column per stage, no connectors.
function stageColumns(db, t, user, stages) {
  if (!stages.length) return '<div class="td-empty">Matches appear here when the tournament starts.</div>';
  return `<div class="td-bracket-scroll"><div class="td-columns">${stages.map((stage) => `<section class="td-column"><header>${esc(stage.label)}<small>${stage.completedAt ? 'Complete' : 'In progress'}</small></header>${stage.matches.map((node) => `<div class="td-col-node">${node.lossGroup === 1 ? '<small class="td-side">One-loss side</small>' : node.lossGroup === 'final' ? '<small class="td-side">Final</small>' : ''}${nodeBox(db, t, node, user)}</div>`).join('')}</section>`).join('')}</div></div>`;
}

function standingsTable(db, t, rows, { qualify = 0, groupLabel = '' } = {}) {
  return `<table class="td-table"><thead><tr><th>#</th><th>${t.mode === '2v2' ? 'Team' : 'Player'}</th><th>P</th><th>W</th><th>L</th><th>Pts</th></tr></thead><tbody>${rows.map((row) => `<tr class="${qualify && row.rank <= qualify ? 'qualify' : ''}${['eliminated', 'disqualified', 'no_show'].includes(String(row.entrant.status)) && t.phase !== 'groups' ? ' out' : ''}" data-name="${esc(row.name.toLowerCase())}"><td>${row.rank}</td><td>${entrantLink(db, t, row.entrant.id)}</td><td>${row.played}</td><td>${row.wins}</td><td>${row.losses}</td><td><b>${row.points}</b></td></tr>`).join('') || `<tr><td colspan="6" class="td-muted">No players yet${groupLabel ? ' in ' + esc(groupLabel) : ''}.</td></tr>`}</tbody></table>`;
}

function groupsView(db, t, user) {
  if (!(t.groups || []).length) {
    const players = t.entrants.length, groups = Math.max(1, Math.ceil(Math.max(players, 2) / Number(t.groupSize || 4)));
    return `<div class="td-empty"><b>Groups are drawn when the tournament starts.</b><span>${players} registered now · about ${groups} group${groups === 1 ? '' : 's'} of ${Number(t.groupSize || 4)} · top ${Number(t.advancePerGroup || 2)} of each group reach the bracket.</span></div>`;
  }
  const groupStages = (t.bracketStages || []).filter((stage) => stage.kind === 'group');
  return `<div class="td-groups">${t.groups.map((group) => {
    const rows = tournamentEngine.standings(db, t, { groupId: group.id });
    const nodes = groupStages.flatMap((stage) => stage.matches.filter((node) => node.groupId === group.id).map((node) => ({ node, stage })));
    return `<section class="td-group"><header><h4>${esc(group.label)}</h4><small>Top ${Number(t.advancePerGroup || 2)} advance</small></header>${standingsTable(db, t, rows, { qualify: Number(t.advancePerGroup || 2), groupLabel: group.label })}${nodes.length ? `<details class="td-group-matches"><summary>Matches (${nodes.filter((x) => x.node.winnerEntrantId).length}/${nodes.length} played)</summary>${nodes.map(({ node, stage }) => `<div class="td-gm${node.winnerEntrantId ? ' done' : ''}"><small>${esc(stage.label.replace('Group ', ''))}</small><span>${entrantLink(db, t, node.entrantAId)} <em>vs</em> ${entrantLink(db, t, node.entrantBId)}</span>${node.winnerEntrantId ? `<b>${esc(tournamentEngine.entrantName(db, t, node.winnerEntrantId))} won</b>` : node.matchId ? `<a href="/matches/${esc(node.matchId)}">Open →</a>` : '<span class="td-muted">Waiting</span>'}</div>`).join('')}</details>` : ''}</section>`;
  }).join('')}</div>`;
}

function bracketTab(db, t, user) {
  const ladder = tournamentEngine.isLadderFormat(t);
  const stageName = t.status === 'completed' ? 'Completed' : t.status === 'cancelled' ? 'Cancelled' : PRE_START.includes(t.status) ? 'Registration' : t.format === 'groups_bracket' ? (t.phase === 'groups' ? 'Group Stage' : 'Knockout Bracket') : ladder ? 'Open match window' : t.format === 'swiss' ? 'Swiss round ' + Number(t.roundCursor || 1) + ' of ' + Number(t.swissRounds || 4) : t.format === 'round_robin' ? 'Round ' + Number(t.roundCursor || 1) + ' of ' + Math.max(1, (t.roundSchedule || []).length) : 'Knockout Bracket';
  const search = `<label class="td-search">${ICONS.search}<input type="search" placeholder="Search player or team" data-td-search aria-label="Search player or team"></label>`;
  const stageCard = (toggle = '') => `<div class="td-stage"><span class="td-stage-icon">${ICONS.trophy}</span><div><small>CURRENT STAGE</small><b>${esc(stageName)}</b></div>${toggle}</div>`;
  if (t.format === 'groups_bracket') {
    const showBracket = t.phase === 'bracket' || t.status === 'completed';
    return `<div data-tabset>${stageCard(`<div class="td-stage-toggle"><button type="button" data-tab="groups" class="${showBracket ? '' : 'active'}">Groups</button><button type="button" data-tab="tree" class="${showBracket ? 'active' : ''}">Bracket</button></div>`)}
      <div data-tab-panel="groups"${showBracket ? ' hidden' : ''}><section class="panel td-card"><div class="td-card-head"><h3>${ICONS.users} Groups</h3>${search}</div>${groupsView(db, t, user)}</section></div>
      <div data-tab-panel="tree"${showBracket ? '' : ' hidden'}><section class="panel td-card"><div class="td-card-head"><h3>${ICONS.trophy} Tournament Bracket</h3>${search}</div>${t.phase !== 'bracket' && t.status !== 'completed' ? '<p class="td-note">The bracket fills in when the group stage ends. Empty boxes show its size.</p>' : ''}${treeBracket(db, t, user)}</section></div></div>`;
  }
  if (t.format === 'single_elimination') {
    return `${stageCard()}<section class="panel td-card"><div class="td-card-head"><h3>${ICONS.trophy} Tournament Bracket</h3>${search}</div>${PRE_START.includes(t.status) ? '<p class="td-note">The bracket is drawn when the tournament starts. Empty boxes show its size.</p>' : ''}${treeBracket(db, t, user)}</section>`;
  }
  if (t.format === 'double_elimination') {
    return `${stageCard()}<section class="panel td-card"><div class="td-card-head"><h3>${ICONS.trophy} Bracket</h3>${search}</div>${stageColumns(db, t, user, t.bracketStages || [])}</section>`;
  }
  const rows = tournamentEngine.standings(db, t);
  const table = `<section class="panel td-card"><div class="td-card-head"><h3>${ICONS.trophy} Standings</h3>${search}</div>${standingsTable(db, t, rows)}</section>`;
  if (ladder) {
    const recent = (t.ladderMatches || []).slice().reverse().slice(0, 16);
    return `${stageCard()}${table}<section class="panel td-card"><div class="td-card-head"><h3>Recent matches</h3><small class="td-muted">${(t.ladderMatches || []).length} played or live</small></div>${recent.length ? `<div class="td-recent">${recent.map((node) => `<div class="td-gm${node.winnerEntrantId ? ' done' : ''}"><span>${entrantLink(db, t, node.entrantAId)} <em>vs</em> ${entrantLink(db, t, node.entrantBId)}</span>${node.winnerEntrantId ? `<b>${esc(tournamentEngine.entrantName(db, t, node.winnerEntrantId))} won</b>` : node.matchId ? `<a href="/matches/${esc(node.matchId)}">Open →</a>` : `<span class="td-muted">${esc(node.status || '')}</span>`}</div>`).join('')}</div>` : '<div class="td-empty">No matches yet.</div>'}</section>`;
  }
  return `${stageCard()}${table}<section class="panel td-card"><div class="td-card-head"><h3>Rounds</h3></div>${stageColumns(db, t, user, t.bracketStages || [])}</section>`;
}

// ---------- Prizes ----------
function prizeRowsHtml(db, t, { limit = 0, compact = false } = {}) {
  const rows = tournamentEngine.prizeRows(t);
  if (!rows.length) return '<div class="td-empty">No Token prizes for this tournament.</div>';
  const shown = limit ? rows.slice(0, limit) : rows;
  return shown.map((row) => {
    const tone = row.from === 1 ? 'gold' : row.from === 2 ? 'silver' : row.from === 3 ? 'bronze' : 'plain';
    const winners = t.status === 'completed' ? t.entrants.filter((e) => Number.isInteger(e.placement) && e.placement >= row.from && e.placement <= row.to && !['disqualified', 'withdrawn', 'no_show'].includes(String(e.status))) : [];
    if (compact) return `<div class="td-top-row"><span class="td-place ${tone}">${esc(row.label)}</span><b>${tokens(row.amountCents)} ${base().tokenIcon('tiny')}</b></div>`;
    return `<div class="td-prize-row ${tone}"><span class="td-prize-icon">${row.from <= 3 ? ICONS.medal(tone) : ICONS.trophy}</span><div><b>${esc(row.label)} Place</b>${row.places > 1 ? `<small>${row.places} places · ${tokens(row.amountCents)} ${t.prizeType === 'bonus' ? 'Bonus Tokens' : 'Tokens'} each</small>` : ''}${winners.length ? `<small class="td-winners">${winners.map((e) => entrantLink(db, t, e.id) + (Number(e.prizeCents) > 0 ? ' · ' + tokens(e.prizeCents) : '')).join(', ')}</small>` : ''}</div><strong>${base().tokenIcon('small')} ${tokens(row.amountCents)}</strong></div>`;
  }).join('');
}

// ---------- Settings form (create + edit) ----------
function settingsForm(db, t = null, { action = '/admin/tournaments', submit = 'Create tournament', id = 'tournamentBuilder' } = {}) {
  const started = Boolean(t && !PRE_START.includes(String(t.status)));
  const lock = started ? ' disabled' : '';
  const val = (key, fallback = '') => esc(t ? (t[key] ?? fallback) : fallback);
  const opt = (value, label, current) => `<option value="${esc(value)}"${String(current) === String(value) ? ' selected' : ''}>${esc(label)}</option>`;
  const formats = [['single_elimination', 'Single Elimination'], ['double_elimination', 'Double Elimination'], ['round_robin', 'Round Robin'], ['swiss', 'Swiss'], ['most_wins', 'Most Wins · unlimited matches'], ['points_race', 'Points Race · unlimited matches'], ['groups_bracket', 'Groups → Bracket']];
  const games = enabledGames(db);
  const rows = t ? tournamentEngine.normalizePrizeSplit(t.prizeSplit) : tournamentEngine.presetSplit('top8', 3000);
  const prizeRow = (row = { from: '', to: '', amountCents: '' }) => `<div class="tf-prize-row"><label><span>From</span><input type="number" name="prizeFrom" min="1" max="128" value="${esc(row.from)}"></label><label><span>To</span><input type="number" name="prizeTo" min="1" max="128" value="${esc(row.to)}"></label><label><span>Tokens per place</span><input type="number" name="prizeAmount" min="0" step="0.01" value="${row.amountCents === '' ? '' : tokens(row.amountCents)}"></label><button class="ghost small" type="button" data-tf-remove title="Remove row">✕</button></div>`;
  const check = (name, on, label, help = '') => `<label class="tf-switch"><input type="checkbox" name="${name}" value="1"${on ? ' checked' : ''}${!['spectatorVisible', 'noShowForfeit', 'autoStartMatches', 'replaceRules'].includes(name) ? lock : ''}><span><b>${label}</b>${help ? `<small>${help}</small>` : ''}</span></label>`;
  const fmt = t ? t.format : 'groups_bracket';
  const presets = esc(JSON.stringify(Object.fromEntries(Object.entries(tournamentEngine.PRIZE_PRESETS).map(([k, p]) => [k, p.rows]))));
  return `<form class="tf" method="post" action="${esc(action)}" id="${esc(id)}" data-tf data-tf-presets="${presets}">
    ${started ? '<p class="tf-locked">This tournament has started: format, size, team size and match rules are locked. You can still change the texts, ready check, no-show rule and prizes.</p>' : ''}
    <fieldset class="tf-group"><legend>Basics</legend><div class="tf-grid">
      <label class="tf-wide"><span>Title</span><input name="title" maxlength="60" required value="${val('title')}" placeholder="1v1 Realistic Group Knockout"></label>
      ${games.length > 1 ? `<label><span>Game</span><select name="gameId" data-pf-select${lock}>${games.map((g) => opt(g.id, g.name, t?.gameId || games[0].id)).join('')}</select></label>` : `<input type="hidden" name="gameId" value="${esc(games[0].id)}">`}
      <label><span>Format</span><select name="format" data-tf-format data-pf-select${lock}>${formats.map(([v, l]) => opt(v, l, fmt)).join('')}</select></label>
      <label><span>Team size</span><select name="mode" data-pf-select${lock}>${db.settings.modes.map((m) => opt(m, m, t?.mode || '1v1')).join('')}</select></label>
      <label><span>Region</span><select name="region" data-pf-select${lock}>${db.settings.regions.map((r) => opt(r, r, t?.region || db.settings.regions[0])).join('')}</select></label>
      <label><span>Max players / teams</span><input type="number" name="maxEntrants" min="2" max="128" value="${val('maxEntrants', 16)}" required data-tf-max${lock}></label>
      <label><span>Seeding</span><select name="seeding" data-pf-select${lock}>${[['registration', 'Registration order'], ['random', 'Random'], ['ranked', 'TokenBlox ranking'], ['manual', 'Manual seed order']].map(([v, l]) => opt(v, l, t?.seeding || 'random')).join('')}</select></label>
    </div></fieldset>
    <fieldset class="tf-group"><legend>Shown to players</legend><div class="tf-grid">
      <label><span>Game mode</span><input name="gameMode" maxlength="40" value="${val('gameMode')}" placeholder="Realistic"></label>
      <label><span>Specification</span><input name="specification" maxlength="60" value="${val('specification')}" placeholder="Pump (Tactical Pistol)"></label>
      <label class="tf-wide"><span>Short description <small>optional</small></span><textarea name="description" maxlength="500" rows="2" placeholder="Anything players should know before they join.">${val('description')}</textarea></label>
      <label class="tf-wide"><span>Extra rules for this tournament <small>one per line, shown next to the game rules</small></span><textarea name="extraRules" rows="3" maxlength="6000" placeholder="Only the Pump (Tactical Pistol) is allowed.">${esc((t?.extraRules || []).join('\n'))}</textarea></label>
    </div>${check('replaceRules', t ? t.replaceRules === true : false, 'Use only these rules', 'Off: the normal game and general rules apply, plus the lines above. On: only the lines above apply in this tournament and its matches.')}</fieldset>
    <fieldset class="tf-group"><legend>Matches</legend><div class="tf-grid">
      <label><span data-tf-ftlabel>First to (bracket)</span><input name="firstTo" maxlength="5" pattern="\\d{1,2}(\\s*\\+\\s*\\d{1,2})?" value="${esc(t?.firstToLabel || '5')}" placeholder="5 or 5+2"${lock}></label>
      <label data-format-fields="groups_bracket"><span>First to (groups)</span><input name="firstToGroups" maxlength="5" pattern="\\d{1,2}(\\s*\\+\\s*\\d{1,2})?" value="${esc(t?.firstToGroupsLabel || '3')}" placeholder="3 or 3+2"${lock}></label>
      <label data-format-fields="single_elimination groups_bracket"><span>First to (final) <small>optional</small></span><input name="firstToFinal" maxlength="5" pattern="\\d{1,2}(\\s*\\+\\s*\\d{1,2})?" value="${esc(t?.firstToFinalLabel || '')}" placeholder="same as bracket"${lock}></label>
      <label><span>Ready check time</span><select name="readyMinutes" data-pf-select>${[3, 5, 7, 10, 15, 20, 30].map((n) => opt(n, n + ' minutes', t?.readyMinutes || 10)).join('')}</select></label>
    </div>
    ${check('noShowForfeit', t ? t.noShowForfeit !== false : true, 'No-show forfeit', 'When the ready check runs out and only one side pressed Ready, that side goes through. Off: staff decide.')}
    ${check('autoStartMatches', t ? t.autoStartMatches === true : true, 'Start matches right away', 'No ready check: every match starts as soon as it is made. A player whose opponent does not show up within 7 minutes can claim a no-show; if it is not answered, staff decide the match.')}
    <div class="tf-grid" data-format-fields="single_elimination"><label><span>Late joins</span><select name="lateJoinMinutes" data-pf-select>${[[0, 'Off · registration closes at the start'], [5, '5 minutes after the start'], [10, '10 minutes after the start'], [15, '15 minutes after the start'], [30, '30 minutes after the start'], [60, '60 minutes after the start']].map(([v, l]) => opt(v, l, t ? (t.lateJoinMinutes ?? 10) : 10)).join('')}</select></label></div>
    <p class="tf-help" data-format-fields="single_elimination">With an odd number of players someone waits in round 1. While late joins are open, a new player takes that waiting slot and their match starts right away as "1v1 Tournament". Round 2 starts when nobody is waiting or late joins close.</p>
    </fieldset>
    <fieldset class="tf-group" data-format-fields="groups_bracket"><legend>Group stage</legend><div class="tf-grid">
      <label><span>Players per group</span><input type="number" name="groupSize" min="3" max="8" value="${val('groupSize', 4)}"${lock}></label>
      <label><span>Advance per group</span><input type="number" name="advancePerGroup" min="1" max="7" value="${val('advancePerGroup', 2)}"${lock}></label>
    </div><p class="tf-help">Groups are balanced (sizes differ by at most one). Odd groups give one player a rest each round.</p></fieldset>
    <fieldset class="tf-group" data-format-fields="swiss"><legend>Swiss</legend><div class="tf-grid"><label><span>Rounds</span><input type="number" name="swissRounds" min="2" max="10" value="${val('swissRounds', 4)}"${lock}></label></div></fieldset>
    <fieldset class="tf-group" data-format-fields="most_wins points_race"><legend>Open match window</legend><div class="tf-grid">
      <label><span>Window</span><select name="openDurationMinutes" data-pf-select${lock}>${[[0, 'Staff finish it'], [30, '30 minutes'], [60, '1 hour'], [120, '2 hours'], [240, '4 hours'], [1440, '24 hours']].map(([v, l]) => opt(v, l, t?.openDurationMinutes ?? 60)).join('')}</select></label>
      <label><span>Max games vs same opponent</span><input type="number" name="maxOpponentRepeats" min="1" max="20" value="${val('maxOpponentRepeats', 2)}"></label>
      <label><span>Minutes between rematches</span><input type="number" name="repeatCooldownMinutes" min="0" max="1440" value="${val('repeatCooldownMinutes', 10)}"></label>
    </div></fieldset>
    <fieldset class="tf-group" data-format-fields="round_robin swiss points_race groups_bracket"><legend>Points</legend><div class="tf-grid">
      <label><span>Points per win</span><input type="number" name="pointsPerWin" min="0" max="100" value="${val('pointsPerWin', 3)}"${lock}></label>
      <label><span>Points per loss</span><input type="number" name="pointsPerLoss" min="0" max="100" value="${val('pointsPerLoss', 0)}"${lock}></label>
    </div></fieldset>
    <fieldset class="tf-group"><legend>Prizes</legend>
      <div class="tf-grid"><label><span>Prize type</span><select name="prizeType"${t?.prizeAwardedAt ? ' disabled' : ''}><option value="tokens"${(t?.prizeType || 'tokens') === 'tokens' ? ' selected' : ''}>Real Tokens (set aside first)</option>${t?.prizeType === 'bonus' || require('./promo').featureOn(db) ? `<option value="bonus"${t?.prizeType === 'bonus' ? ' selected' : ''}>Bonus Tokens · promotional, owner only</option>` : ''}</select></label><label><span>Total prize pool (Tokens)</span><input type="number" name="prizeTokens" min="0" step="0.01" value="${t ? tokens(t.prizeCents) : 30}" data-tf-pool${t?.prizeAwardedAt ? ' disabled' : ''}></label>
      <div class="tf-presets"><span>Quick split</span>${Object.entries(tournamentEngine.PRIZE_PRESETS).map(([k, p]) => `<button class="ghost small" type="button" data-tf-preset="${k}">${esc(p.label)}</button>`).join('')}</div></div>
      <div class="tf-prize-rows" data-tf-rows>${(rows.length ? rows : [{ from: 1, to: 1, amountCents: t?.prizeCents || 0 }]).map(prizeRow).join('')}</div>
      <template data-tf-row-template>${prizeRow()}</template>
      <div class="tf-prize-foot"><button class="secondary small" type="button" data-tf-add>+ Add place</button><span class="tf-total" data-tf-total></span></div>
      <p class="tf-help">Each row pays that amount to every place in it (3 to 4 = 3rd and 4th). Players who share a finish split those places' prizes. Places nobody reaches are not paid. The rows must add up to the pool.</p>
    </fieldset>
    <fieldset class="tf-group"><legend>Start &amp; check-in</legend><div class="tf-grid">
      ${t ? '' : `<label><span>Starts at · your local time <small>empty = staff start it</small></span><input type="datetime-local" name="startsAtLocal" data-iso-target="startsAt" data-min-now></label><input type="hidden" name="startsAt"><input type="hidden" name="startsAtTz">`}
      <label><span>Check-in opens</span><select name="checkInLeadMinutes" data-pf-select${lock}>${[10, 15, 30, 60].map((n) => opt(n, (n === 60 ? '1 hour' : n + ' min') + ' before start', t?.checkInLeadMinutes || 15)).join('')}</select></label>
    </div>
    ${check('checkInRequired', t ? t.checkInRequired : true, 'Require check-in', 'Players who do not check in before the start lose their slot.')}
    ${check('spectatorVisible', t ? t.spectatorVisible !== false : true, 'Public spectating', 'Anyone can open the tournament matches.')}
    </fieldset>
    ${t ? '' : '<div class="tf-template"><label class="tf-switch"><input type="checkbox" name="saveTemplate" value="1"><span><b>Save as a template</b><small>Reuse these settings with one click.</small></span></label><input name="templateName" maxlength="60" placeholder="Template name · optional"></div>'}
    <button class="primary tf-submit" type="submit">${esc(submit)}</button>
  </form>`;
}

// ---------- The page ----------
function tournamentDetailPage(db, user, t, flash = '') {
  const B = base();
  tournamentEngine.ensureTournament(t);
  const entrant = user ? t.entrants.find((item) => tournamentEngine.entrantPlayerIds(db, t, item.id).includes(user.id)) || null : null;
  const ownedTeams = user ? (db.teams || []).filter((team) => team.ownerId === user.id && (team.memberIds || []).length === 2) : [];
  const max = t.maxEntrants || t.maxPlayers || 0;
  const registered = t.entrants.filter((e) => !['withdrawn'].includes(String(e.status))).length;
  const ladder = tournamentEngine.isLadderFormat(t);
  const preStart = PRE_START.includes(t.status);
  const [statusLabel, statusTone] = statusInfo(t);
  const entrantPlayers = entrant ? tournamentEngine.entrantPlayerIds(db, t, entrant.id) : [];
  const queued = entrant && (t.ladderQueue || []).includes(entrant.id);
  const activeMatch = entrant ? (db.matches || []).find((m) => m.tournamentId === t.id && !['settled', 'cancelled', 'no_contest'].includes(String(m.status)) && matchPlayerIds(m).some((uid) => entrantPlayers.includes(uid))) : null;
  const unit = t.mode === '2v2' ? 'teams' : 'players';

  // Header and the four numbers
  const head = `<header class="td-head"><a class="td-back" href="/tournaments" aria-label="Back to tournaments">${ICONS.back}</a><div class="td-title"><div class="td-title-row"><h1>${esc(t.title)}</h1><span class="td-status ${statusTone}">${esc(statusLabel)}</span></div><div class="td-tags">${t.specification ? `<span class="td-spec">${esc(t.specification.toUpperCase())}</span>` : ''}<span class="td-tag">${esc(tournamentEngine.formatLabel(t.format))}</span><span class="td-tag">${esc(t.mode)}</span><span class="td-tag">${esc(t.region)}</span>${require('./store').playerGameName(db, t.gameId) ? `<span class="td-tag">${esc(gameName(db, t.gameId))}</span>` : ''}</div></div></header>`;
  const startCell = t.startsAt && preStart ? B.localTime(t.startsAt, 'datetime') : t.startedAt ? B.localTime(t.startedAt, 'datetime') : 'Set by staff';
  const stats = `<section class="td-stats"><div class="td-stat prize"><b>${B.tokenIcon('small')} ${tokens(t.prizeCents)}</b><small>${t.prizeType === 'bonus' ? 'Bonus Token Prize Pool' : 'Prize Pool'}</small></div><div class="td-stat"><b><i>${ICONS.users}</i>${registered}/${max}</b><small>${t.mode === '2v2' ? 'Teams' : 'Players'}</small></div><div class="td-stat"><b><i class="violet">${ICONS.pad}</i>${esc(t.gameMode || t.mode)}</b><small>Mode</small></div><div class="td-stat"><b><i class="green">${ICONS.calendar}</i>${startCell}</b><small>${t.startedAt && !preStart ? 'Started' : 'Start Time'}</small></div></section>`;

  // What the player can do right now
  const withdraw = entrant && preStart ? `<form method="post" action="/tournaments/${esc(t.id)}/withdraw" data-confirm="${t.mode === '2v2' ? 'Withdraw your team from this tournament? Your teammate will be notified and the slot opens for someone else.' : 'Leave this tournament? Your slot opens for someone else.'}" data-confirm-tone="danger"><button class="ghost small" type="submit">${t.mode === '2v2' ? 'Withdraw team' : 'Leave tournament'}</button></form>` : '';
  let action = '';
  // Reserve list (single elimination): a checked-in reserve replaces a round-1 no-show.
  const reserves = (t.reserves || []).filter((r) => ['reserve', 'checked_in'].includes(r.status));
  const myReserve = user ? reserves.find((r) => tournamentEngine.reservePlayerIds(db, r).includes(user.id)) : null;
  const reservePos = myReserve ? reserves.indexOf(myReserve) + 1 : 0;
  if (myReserve && !entrant && ['open', 'full', 'checkin', 'running'].includes(t.status)) {
    const checked = myReserve.checkedInUserIds.includes(user.id);
    action = `<div class="td-action${checked ? ' ok' : ''}"><div><small>RESERVE #${reservePos}</small><b>${t.status === 'checkin' ? (checked ? 'You are checked in as a reserve.' : 'Check in so you can replace a no-show.') : t.status === 'running' ? 'If a player misses their round 1 match, you take their place.' : 'You are on the reserve list.'}</b><span>Reserves only play if a round 1 player does not show up.</span></div>${t.status === 'checkin' && !checked ? `<form method="post" action="/tournaments/${esc(t.id)}/check-in"><button class="primary big" type="submit">Check in</button></form>` : ''}${['open', 'full', 'checkin'].includes(t.status) ? `<form method="post" action="/tournaments/${esc(t.id)}/reserve/leave" data-confirm="Leave the reserve list?"><button class="ghost small" type="submit">Leave reserve list</button></form>` : ''}</div>`;
  } else if (['open', 'full'].includes(t.status) && !entrant) {
    if (registered >= max && tournamentEngine.reservesAllowed(t) && reserves.length < tournamentEngine.MAX_RESERVES) action = t.mode === '2v2'
      ? (ownedTeams.length ? `<form class="td-action" method="post" action="/tournaments/${esc(t.id)}/reserve"><div><small>REGISTRATION FULL · RESERVE LIST</small><b>Join as a reserve team (${reserves.length}/${tournamentEngine.MAX_RESERVES}).</b><span>A checked-in reserve replaces a team that misses its round 1 match.</span></div><select name="teamId" required data-pf-select aria-label="Your team"><option value="">Choose team</option>${ownedTeams.map((team) => `<option value="${esc(team.id)}">${esc(team.name)}</option>`).join('')}</select><button class="secondary" type="submit">Join reserve list</button></form>` : `<div class="td-action"><div><small>REGISTRATION FULL</small><b>All ${max} slots are taken.</b></div></div>`)
      : `<form class="td-action" method="post" action="/tournaments/${esc(t.id)}/reserve"><div><small>REGISTRATION FULL · RESERVE LIST</small><b>Join as a reserve (${reserves.length}/${tournamentEngine.MAX_RESERVES}).</b><span>A checked-in reserve replaces a player who misses their round 1 match.</span></div><button class="secondary big" type="submit">Join reserve list</button></form>`;
    else if (registered >= max) action = `<div class="td-action"><div><small>REGISTRATION FULL</small><b>All ${max} slots are taken.</b><span>If someone leaves before the start, a slot opens again.</span></div></div>`;
    else if (t.mode === '2v2') action = ownedTeams.length ? `<form class="td-action" method="post" action="/tournaments/${esc(t.id)}/join"><div><small>REGISTER YOUR 2V2 TEAM</small><b>Free entry · you and one teammate</b></div><select name="teamId" required data-pf-select aria-label="Your team"><option value="">Choose team</option>${ownedTeams.map((team) => `<option value="${esc(team.id)}">${esc(team.name)}</option>`).join('')}</select><button class="primary" type="submit">Register team</button></form>` : `<div class="td-action"><div><small>2V2 TEAM REQUIRED</small><b>Create a full 2-player team first.</b></div><a class="button secondary" href="/teams">Manage teams</a></div>`;
    else action = `<form class="td-action" method="post" action="/tournaments/${esc(t.id)}/join"><div><small>FREE TO ENTER</small><b>${max - registered} of ${max} slots left.</b>${t.startsAt ? `<span>Starts in ${B.countdown(t.startsAt)}${t.checkInRequired ? ' · check-in opens ' + Number(t.checkInLeadMinutes || 15) + ' min before' : ''}</span>` : ''}</div><button class="primary big" type="submit">Register now</button></form>`;
  } else if (entrant && t.status === 'checkin') {
    const checked = entrant.checkedInUserIds.includes(user.id);
    action = checked ? `<div class="td-action ok"><div><small>CHECKED IN</small><b>You are checked in${entrant.checkedInAt ? '' : ' · waiting for your teammate'}.</b></div>${withdraw}</div>` : `<div class="td-action"><div><small>CHECK-IN OPEN</small><b>Confirm you are here and ready to play.</b>${t.startsAt && !t.scheduleMissedAt ? `<span>Players who are not checked in by ${B.localTime(t.startsAt, 'time')} lose their slot.</span>` : ''}</div><form method="post" action="/tournaments/${esc(t.id)}/check-in"><button class="primary big" type="submit">Check in</button></form>${withdraw}</div>`;
  } else if (!entrant && t.status === 'running' && tournamentEngine.lateJoinOpen(t)) {
    // Late join: somebody is waiting in round 1, so a new player can still take their slot.
    const waiting = tournamentEngine.waitingNodes(t).length, ends = tournamentEngine.lateJoinEndsAt(t);
    const pitch = `<div><small>JOIN NOW · MATCH STARTS RIGHT AWAY</small><b>${waiting} ${waiting === 1 ? 'player is' : 'players are'} waiting for an opponent.</b><span>Join and you are paired with a waiting player straight away. Late joins close in ${B.countdown(ends, 'a moment')}.</span></div>`;
    action = t.mode === '2v2'
      ? (ownedTeams.length ? `<form class="td-action" method="post" action="/tournaments/${esc(t.id)}/join">${pitch}<select name="teamId" required data-pf-select aria-label="Your team"><option value="">Choose team</option>${ownedTeams.map((team) => `<option value="${esc(team.id)}">${esc(team.name)}</option>`).join('')}</select><button class="primary" type="submit">Join with team</button></form>` : `<div class="td-action">${pitch}<a class="button secondary" href="/teams">Manage teams</a></div>`)
      : `<form class="td-action" method="post" action="/tournaments/${esc(t.id)}/join">${pitch}<button class="primary big" type="submit">Join and play</button></form>`;
  } else if (entrant && t.status === 'running' && activeMatch) {
    action = activeMatch.status === 'ready'
      ? `<div class="td-action ok"><div><small>YOUR MATCH IS READY</small><b>Open your match room and press Ready.</b></div><a class="button primary big" href="/matches/${esc(activeMatch.id)}">Open match</a></div>`
      : `<div class="td-action ok"><div><small>YOUR MATCH IS LIVE</small><b>Your ${esc(t.mode)} Tournament match has started. Play now.</b></div><a class="button primary big" href="/matches/${esc(activeMatch.id)}">Open match</a></div>`;
  } else if (entrant && t.status === 'running' && ladder) {
    action = t.pausedAt ? `<div class="td-action"><div><small>PAUSED</small><b>Staff paused matchmaking. Your results are saved.</b></div></div>`
      : queued ? `<form class="td-action" method="post" action="/tournaments/${esc(t.id)}/leave-queue"><div><small>SEARCHING</small><b>Waiting for a free opponent.</b><span>You are matched with the next player who is not already playing.</span></div><button class="danger-outline" type="submit">Cancel search</button></form>`
        : `<form class="td-action" method="post" action="/tournaments/${esc(t.id)}/queue"><div><small>${t.format === 'most_wins' ? 'MOST WINS' : 'POINTS RACE'}</small><b>Find your next match.</b></div><button class="primary big" type="submit">Find opponent</button></form>`;
  } else if (entrant && preStart) {
    action = `<div class="td-action ok"><div><small>YOU ARE REGISTERED</small><b>${t.mode === '2v2' ? esc(tournamentEngine.entrantName(db, t, entrant.id)) + ' holds a slot.' : 'Your slot is saved.'}</b><span>${t.checkInRequired ? 'Check-in opens before the start. You will get a notification.' : 'You will get a notification when it starts.'}</span></div>${withdraw}</div>`;
  } else if (entrant && t.status === 'running') {
    const out = ['eliminated', 'disqualified', 'no_show'].includes(String(entrant.status));
    action = `<div class="td-action${out ? '' : ' ok'}"><div><small>YOUR STATUS</small><b>${out ? 'You are out of this tournament.' : 'Still in. Your next match appears here when it is ready.'}</b></div></div>`;
  } else if (entrant && t.status === 'completed' && Number.isInteger(entrant.placement)) {
    action = `<div class="td-action ok"><div><small>YOUR RESULT</small><b>${esc(tournamentEngine.placeLabel(entrant.placement, entrant.placementTo || entrant.placement))} place${Number(entrant.prizeCents) > 0 ? ' · won ' + tournamentEngine.prizeMoney(t, entrant.prizeCents) : ''}</b></div></div>`;
  }
  if (t.status === 'running' && tournamentEngine.lateJoinOpen(t) && entrant && tournamentEngine.waitingNodes(t).some((n) => n.winnerEntrantId === entrant.id)) {
    action = `<div class="td-action ok"><div><small>WAITING FOR AN OPPONENT</small><b>You have a bye for now.</b><span>If a new player joins in the next ${B.countdown(tournamentEngine.lateJoinEndsAt(t), 'moment')}, you play them right away. Otherwise you go through to the next round.</span></div></div>`;
  }
  if (t.scheduleMissedAt && preStart) action += `<div class="td-action warn"><div><small>DELAYED</small><b>This tournament did not start on time.</b><span>${esc(t.scheduleIssue || '')} Staff will start, reschedule or cancel it.</span></div></div>`;
  if (t.status === 'cancelled') action = `<div class="td-action warn"><div><small>CANCELLED</small><b>${esc(t.cancelReason || 'This tournament was cancelled.')}</b></div></div>`;

  // Overview
  const pct = max ? Math.min(100, Math.round(registered / max * 100)) : 0;
  const info = formatInfo(t);
  const ft = (label) => esc(label);
  const settingsRows = [
    t.format === 'groups_bracket' ? ['First To (Groups)', ft(t.firstToGroupsLabel || t.firstToLabel || t.firstTo)] : null,
    [t.format === 'groups_bracket' || t.format === 'single_elimination' ? 'First To (Bracket)' : 'First To', ft(t.firstToLabel || t.firstTo)],
    t.firstToFinal ? ['First To (Final)', ft(t.firstToFinalLabel || t.firstToFinal)] : null,
    t.gameMode ? ['Mode', esc(t.gameMode)] : null,
    t.specification ? ['Specification', esc(t.specification)] : null,
    ['Team size', esc(t.mode)],
    ['Region', esc(t.region)],
    ['Entry Fee', '<span class="td-free">Free to Enter</span>'],
    ['Check-in', t.checkInRequired ? 'Opens ' + Number(t.checkInLeadMinutes || 15) + ' min before start' : 'Not needed'],
    ['Ready check', t.autoStartMatches ? 'Off · matches start right away' : Number(t.readyMinutes || 10) + ' min' + (t.noShowForfeit !== false ? ' · no-show forfeits' : '')],
    t.format === 'single_elimination' ? ['Late joins', Number(t.lateJoinMinutes) ? Number(t.lateJoinMinutes) + ' min after the start' + (t.lateJoinClosedAt ? ' · closed' : '') : 'Off'] : null,
    (t.extraRules || []).length ? ['Rules', t.replaceRules ? 'Tournament rules only' : 'Game rules + tournament rules'] : null
  ].filter(Boolean);
  const rules = B.rulesTabs(db, t.gameId, { title: 'Rules', extraRules: t.extraRules, replace: t.replaceRules === true });
  const participants = t.entrants.filter((e) => !['withdrawn'].includes(String(e.status))).slice().sort((a, b) => (t.status === 'completed' ? Number(a.placement || 999) - Number(b.placement || 999) : 0) || Number(a.seed || 999) - Number(b.seed || 999) || a.registrationIndex - b.registrationIndex);
  const participantCard = (e) => {
    const out = ['eliminated', 'disqualified', 'no_show'].includes(String(e.status));
    const name = tournamentEngine.entrantName(db, t, e.id);
    if (e.type === 'team') {
      const members = tournamentEngine.entrantPlayerIds(db, t, e.id).map((uid) => db.users.find((u) => u.id === uid)).filter(Boolean);
      return `<div class="td-person${out ? ' out' : ''}${e.status === 'champion' ? ' champ' : ''}" data-name="${esc(name.toLowerCase())}">${B.userAvatar(members[0] || {}, 'sm')}<span><b>${esc(name)}</b><small>${members.map((u) => `<a href="/players/${encodeURIComponent(u.username)}" data-player-card="${esc(u.username)}">${esc(u.username)}</a>`).join(' + ')}</small></span></div>`;
    }
    const u = db.users.find((x) => x.id === e.id);
    return `<a class="td-person${out ? ' out' : ''}${e.status === 'champion' ? ' champ' : ''}" href="/players/${encodeURIComponent(name)}" data-player-card="${esc(name)}" data-name="${esc(name.toLowerCase())}">${B.userAvatar(u || {}, 'sm')}<b>${esc(name)}</b>${e.status === 'champion' ? `<i title="Champion">${ICONS.trophy}</i>` : ''}</a>`;
  };
  const overview = `
    <section class="panel td-card td-progress"><div class="td-progress-top"><span>Registration Progress</span><b>${registered} / ${max} ${unit}</b></div><div class="td-bar"><span style="width:${pct}%"></span></div><div class="td-progress-scale"><span>0%</span><span>${pct}% filled</span><span>100%</span></div></section>
    ${t.description ? `<section class="panel td-card td-about"><h3>${ICONS.info} About this tournament</h3><p>${esc(t.description)}</p></section>` : ''}
    <section class="panel td-card td-format"><h3>${ICONS.users} ${esc(info.title)} Information</h3><p>${esc(info.intro)}</p><ol>${info.steps.map(([title, textValue]) => `<li><b>${esc(title)}.</b> ${esc(textValue)}</li>`).join('')}</ol></section>
    <div class="td-two"><section class="panel td-card td-settings"><h3>Tournament Settings</h3><dl>${settingsRows.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${v}</dd></div>`).join('')}</dl></section>
    <section class="panel td-card td-top"><div class="td-top-head"><h3>Top Prizing</h3><span>${ICONS.trophy} ${tokens(t.prizeCents)}${t.prizeType === 'bonus' ? ' Bonus Tokens' : ''}</span></div>${prizeRowsHtml(db, t, { limit: 3, compact: true })}<button class="td-link" type="button" data-tab-jump="prizes">View all prizes</button></section></div>
    <section class="panel td-card td-rules">${rules}</section>
    <section class="td-people-wrap"><h3>Participants (${participants.length})</h3>${participants.length ? `<div class="td-people">${participants.map(participantCard).join('')}</div>` : '<div class="panel td-empty">Nobody has registered yet. Be the first!</div>'}</section>`;

  const prizes = `<section class="panel td-card td-prizes"><h3>${ICONS.trophy} Prize Distribution</h3><div class="td-pool"><small>${t.prizeType === 'bonus' ? 'TOTAL BONUS TOKEN PRIZE POOL' : 'TOTAL PRIZE POOL'}</small><b>${B.tokenIcon('large')}${tokens(t.prizeCents)}</b></div>${prizeRowsHtml(db, t)}${t.status === 'completed' ? '' : '<p class="td-note">Prizes are paid into the winners\' wallets automatically when the tournament ends. Players who share a place split those places\' prizes.</p>'}</section>`;

  const bracketLabel = t.format === 'groups_bracket' ? 'Groups & Bracket' : ['single_elimination', 'double_elimination'].includes(t.format) ? 'Bracket' : 'Standings';
  const tabs = [['overview', 'Overview', overview], ['prizes', 'Prizes', prizes], ['bracket', bracketLabel, bracketTab(db, t, user)]];
  if (require('./roles').can(db, user, 'tournaments')) tabs.push(['staff', 'Staff', staffTab(db, user, t)]);
  const body = `<main class="app-shell td">${head}${stats}${action}${['completed', 'cancelled'].includes(String(t.status)) ? '' : B.recordTip('tournament')}
    <section class="td-tabs-wrap" data-tabset="hash"><nav class="td-tabs" role="tablist">${tabs.map(([k, l], i) => `<button type="button" role="tab" data-tab="${k}" class="${i === 0 ? 'active' : ''}" aria-selected="${i === 0}">${esc(l)}${k === 'staff' && ((t.needsAdmin && !['completed', 'cancelled'].includes(String(t.status))) || (t.scheduleMissedAt && preStart)) ? ' <i class="td-alert" title="Needs staff"></i>' : ''}</button>`).join('')}</nav>${tabs.map(([k, , html], i) => `<div class="td-panel" data-tab-panel="${k}"${i === 0 ? '' : ' hidden'}>${html}</div>`).join('')}</section>
    <script nonce="${CSP_MARK}" data-soft>(()=>{document.querySelectorAll('[data-td-search]').forEach(input=>input.addEventListener('input',()=>{const q=input.value.trim().toLowerCase();const scope=input.closest('.td-card')||document;scope.querySelectorAll('[data-name]').forEach(el=>{const hit=q&&el.dataset.name.includes(q);el.classList.toggle('td-hit',Boolean(hit));el.classList.toggle('td-dim',Boolean(q)&&!hit)});const first=scope.querySelector('.td-hit');if(first)first.scrollIntoView({block:'nearest',inline:'center',behavior:'smooth'})}))})()</script></main>`;
  return B.layout({ title: t.title, user, active: 'tournaments', flash, body, guest: true });
}

// ---------- Staff tab ----------
// Delete a past (completed or cancelled) tournament from every list, for the owner and staff
// with "Delete old content". It is only hidden: prizes, ledger entries and stats stay.
function deleteTournamentForm(db, user, t, back) {
  if (!['completed', 'cancelled'].includes(String(t.status)) || !require('./roles').can(db, user, 'delete_content')) return '';
  return `<form method="post" action="/admin/tournaments/${esc(t.id)}/delete" class="trn-delete" data-confirm="Delete this past tournament from every list? Prizes already paid and player stats stay as they are." data-confirm-tone="danger" data-confirm-title="Delete the tournament?"><input type="hidden" name="back" value="${esc(back)}"><button class="danger-outline small" type="submit">Delete tournament</button></form>`;
}
function staffTab(db, user, t) {
  const B = base();
  const preStart = PRE_START.includes(t.status);
  const stuckGroups = t.status === 'running' && tournamentEngine.groupStageStuck(t);
  const canFinalize = (['round_robin', 'swiss', 'most_wins', 'points_race'].includes(t.format) || stuckGroups) && t.status === 'running';
  const attention = t.syncIssue && !['completed', 'cancelled'].includes(String(t.status)) ? 'Automatic updates for this tournament failed (' + t.syncIssue + '). It is retried every 10 minutes and the other tournaments keep running.' : t.scheduleMissedAt && preStart ? 'Missed its start time. Start it, pick a new time or cancel it.' : t.needsAdmin && !['completed', 'cancelled'].includes(String(t.status)) ? (stuckGroups ? t.phaseIssue + ' Finalize it by the group standings, or cancel it.' : t.phaseIssue || ((t.bracketStages || []).some((st) => (st.matches || []).some((n) => n.status === 'staff_review' && !n.winnerEntrantId)) ? 'A no-show is awaiting your decision: record the result in Open matches (nothing is decided automatically).' : 'A match needs a staff result (see below).')) : '';
  const schedule = preStart ? `<form class="td-staff-row" method="post" action="/admin/tournaments/${esc(t.id)}/schedule"><label><span>Start time · your local time</span><input type="datetime-local" name="startsAtLocal" data-iso-target="startsAt" data-min-now${t.startsAt ? ` data-initial="${esc(t.startsAt)}"` : ''} required></label><input type="hidden" name="startsAt"><input type="hidden" name="startsAtTz"><button class="secondary" type="submit">${t.startsAt ? 'Save new start time' : 'Set start time'}</button></form>${t.startsAt ? `<form method="post" action="/admin/tournaments/${esc(t.id)}/schedule" data-confirm="Remove the scheduled start? The tournament will only start when staff press Start."><input type="hidden" name="clear" value="1"><button class="ghost small" type="submit">Remove start time</button></form>` : ''}` : '';
  const actions = [
    t.status === 'checkin' ? `<form method="post" action="/admin/tournaments/${esc(t.id)}/reopen-registration" data-confirm="Reopen registration? Current check-ins will reset."><button class="secondary" type="submit">Reopen registration</button></form>` : '',
    ['open', 'full'].includes(t.status) && t.checkInRequired ? `<form method="post" action="/admin/tournaments/${esc(t.id)}/open-checkin"><button class="secondary" type="submit">Open check-in</button></form>` : '',
    tournamentEngine.lateJoinOpen(t) ? `<form method="post" action="/admin/tournaments/${esc(t.id)}/close-late-joins" data-confirm="Close late joins now? Players still waiting go through on their bye and round 2 starts."><button class="secondary" type="submit">Close late joins (${tournamentEngine.waitingNodes(t).length} waiting)</button></form>` : '',
    preStart ? `<form method="post" action="/admin/tournaments/${esc(t.id)}/start" data-confirm="Start this tournament now? Registration will close."><button class="primary" type="submit">Start tournament</button></form>` : '',
    t.status === 'running' && !t.pausedAt ? `<form method="post" action="/admin/tournaments/${esc(t.id)}/pause"><button class="secondary" type="submit">Pause</button></form>` : '',
    t.status === 'running' && t.pausedAt ? `<form method="post" action="/admin/tournaments/${esc(t.id)}/resume"><button class="primary" type="submit">Resume</button></form>` : '',
    (t.unpaidPrizes || []).some((x) => !x.paidAt) ? `<form class="td-staff-row" method="post" action="/admin/tournaments/${esc(t.id)}/pay-unpaid" data-confirm="Pay the unpaid prizes (owner only)? Token prizes are paid from business funds; Bonus Token prizes are credited as Bonus Tokens."><span>${(t.unpaidPrizes || []).filter((x) => !x.paidAt).length} prize(s) were never funded and are unpaid.</span><button class="primary" type="submit">Fund and pay them</button></form>` : '',
    canFinalize ? `<form class="td-staff-row" method="post" action="/admin/tournaments/${esc(t.id)}/finalize" data-confirm="${stuckGroups ? 'Finalize using the group standings? The group winner becomes champion.' : 'Finalize using the current standings?'}"><input name="reason" minlength="5" maxlength="300" placeholder="Finalization reason" required><button class="secondary" type="submit">Finalize standings</button></form>` : '',
    !['completed', 'cancelled'].includes(t.status) ? `<form class="td-staff-row" method="post" action="/admin/tournaments/${esc(t.id)}/cancel" data-confirm="Cancel this tournament? Open matches stop and every entrant is told your reason." data-confirm-tone="danger" data-confirm-title="Cancel the tournament?"><input name="reason" minlength="5" maxlength="300" placeholder="Cancellation reason" required><button class="danger" type="submit">Cancel tournament</button></form>` : ''
  ].filter(Boolean).join('');
  const open = [];
  for (const stage of t.bracketStages || []) for (const node of stage.matches || []) if (!node.winnerEntrantId && node.entrantAId && node.entrantBId && !['void', 'bye'].includes(node.status)) open.push({ stage, node });
  const nameOf = (id) => tournamentEngine.entrantName(db, t, id);
  const results = open.length ? open.map(({ stage, node }) => `<div class="td-staff-match${node.status === 'needs_admin' || node.status === 'staff_review' ? ' alert' : ''}"><div><b>${esc(nameOf(node.entrantAId))} vs ${esc(nameOf(node.entrantBId))}</b>${node.status === 'staff_review' ? `<span class="td-review-tag">Awaiting staff review${node.reviewOpenedAt ? ' since ' + B.localTime(node.reviewOpenedAt, 'short') : ''} · ready: ${esc(nameOf(node.reviewForfeitWinnerId))}</span>` : ''}<small>${esc(stage.label)}${node.issue ? ' · ' + esc(node.issue) : ''}${node.matchId ? ` · <a href="/matches/${esc(node.matchId)}">open match</a>` : ''}</small></div><form method="post" action="/admin/tournaments/${esc(t.id)}/bracket/${esc(node.id)}/winner" data-confirm="Record this result? The bracket moves on right away." data-confirm-tone="danger" data-confirm-title="Decide this tournament match?"><select name="winnerEntrantId" required data-pf-select aria-label="Winner"><option value="">Winner / forfeit</option><option value="${esc(node.entrantAId)}">${esc(nameOf(node.entrantAId))}</option><option value="${esc(node.entrantBId)}">${esc(nameOf(node.entrantBId))}</option></select><input name="reason" minlength="5" maxlength="300" placeholder="Required reason" required><button class="danger small" type="submit">Record result</button></form></div>`).join('') : '<div class="td-muted">No open matches.</div>';
  const entrants = t.entrants.slice().sort((a, b) => Number(a.seed || 999) - Number(b.seed || 999) || a.registrationIndex - b.registrationIndex).map((e) => {
    const name = nameOf(e.id);
    const manage = preStart ? `${t.seeding === 'manual' ? `<form method="post" action="/admin/tournaments/${esc(t.id)}/entrants/${encodeURIComponent(e.id)}/seed"><input type="number" min="1" max="128" name="seed" value="${e.seed || e.registrationIndex + 1}" required aria-label="Seed"><button class="secondary small" type="submit">Seed</button></form>` : ''}<form method="post" action="/admin/tournaments/${esc(t.id)}/entrants/${encodeURIComponent(e.id)}/remove" data-confirm="Remove this entrant before the tournament starts?" data-confirm-tone="danger"><input name="reason" minlength="5" maxlength="300" placeholder="Removal reason" required><button class="danger small" type="submit">Remove</button></form>`
      : t.status === 'running' && !['champion', 'disqualified', 'withdrawn', 'no_show', 'eliminated'].includes(String(e.status)) ? `<details class="td-dq"><summary>Disqualify</summary><form method="post" action="/admin/tournaments/${esc(t.id)}/entrants/${encodeURIComponent(e.id)}/disqualify" data-confirm="Disqualify ${esc(name)}? Their open match is awarded to the opponent." data-confirm-tone="danger" data-confirm-title="Disqualify this entrant?"><input name="reason" minlength="5" maxlength="300" placeholder="Required reason" required><button class="danger small" type="submit">Disqualify</button></form></details>` : '';
    const mark = preStart ? (e.seed ? '#' + e.seed : '—') : Number.isInteger(e.placement) ? tournamentEngine.ordinal(e.placement) : e.groupId ? esc((t.groups || []).find((g) => g.id === e.groupId)?.label.replace('Group ', '') || '') : '—';
    return `<div class="td-staff-entrant"><span class="td-seed">${mark}</span><b>${esc(name)}</b><em>${esc(String(e.status || 'registered').replaceAll('_', ' '))}</em><div>${manage}</div></div>`;
  }).join('') || '<div class="td-muted">No entrants yet.</div>';
  return `${attention ? `<div class="td-action warn"><div><small>NEEDS STAFF</small><b>${esc(attention)}</b></div></div>` : ''}
    <section class="panel td-card"><h3>Controls</h3>${schedule}<div class="td-staff-actions">${actions || '<span class="td-muted">Nothing to do: the tournament has ended.</span>'}${deleteTournamentForm(db, user, t, '/tournaments?tab=past')}</div></section>
    ${t.status === 'running' && require('./roles').isOwner(user) ? (() => { const list = tournamentEngine.correctableResults(db, t); return list.length ? `<section class="panel td-card"><h3>Correct a recorded result</h3><p class="td-note">Owner only, with a fresh two-step code. The win goes to the other side; a later match that was not played yet starts again with the corrected player.</p><form class="td-staff-row" method="post" action="/admin/tournaments/${esc(t.id)}/correct-result" data-confirm="Give this win to the other side? Both sides are told your reason." data-confirm-tone="danger" data-confirm-title="Correct this result?"><select name="nodeId" required data-pf-select aria-label="Result"><option value="">Choose a result</option>${list.map(({ stage, node }) => `<option value="${esc(node.id)}">${esc((stage.label || '') + ': ' + nameOf(node.winnerEntrantId) + ' beat ' + nameOf(node.loserEntrantId) + ' → give the win to ' + nameOf(node.loserEntrantId))}</option>`).join('')}</select><input name="reason" minlength="5" maxlength="300" placeholder="Required reason" required><button class="danger small" type="submit">Correct result</button></form></section>` : ''; })() : ''}
    ${t.status === 'running' ? `<section class="panel td-card"><h3>Open matches</h3><p class="td-note">Record a result only for forfeits, no-shows or a decision staff made.</p>${results}</section>` : ''}
    <section class="panel td-card"><h3>Entrants (${t.entrants.length})</h3><div class="td-staff-entrants">${entrants}</div></section>
    ${['completed', 'cancelled'].includes(t.status) ? '' : `<section class="panel td-card"><h3>Edit settings</h3>${settingsForm(db, t, { action: '/admin/tournaments/' + t.id + '/settings', submit: 'Save settings', id: 'tournamentSettings' })}</section>`}`;
}

module.exports = { deleteTournamentForm, tournamentDetailPage, settingsForm, treeBracket, formatInfo, statusInfo, prizeRowsHtml, plannedBracketSize };
