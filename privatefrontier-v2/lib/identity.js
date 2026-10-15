// Hidden opponents. In a normal match nobody sees who they are playing until both sides
// pressed Ready and the match started (match.startedAt). Until then the other side shows
// as "Opponent" everywhere: the match room, chat, match events, lists, history, live
// updates, notifications and the bot API. A match that is cancelled before it starts stays
// hidden for good, so cancelling a ready check cannot be used to peek.
// Staff always see names. This holds for every match: challenges, rematches, Doubles and
// tournament matches too.
// Admin → Platform → "Hide opponents until both are ready" switches it off.

function hidingEnabled(db) {
  return db?.settings?.hideOpponentNames !== false;
}

function hiddenMatch(db, match) {
  if (!hidingEnabled(db) || !match) return false;
  // No exceptions: challenges, Rematch / Double and tournament matches are hidden too, until the
  // match has started.
  return !match.startedAt;
}

function sidePlayers(match, side) {
  if (side === 'creator') return Array.isArray(match.creatorPlayerIds) && match.creatorPlayerIds.length ? match.creatorPlayerIds : [match.creatorId].filter(Boolean);
  return Array.isArray(match.joinerPlayerIds) && match.joinerPlayerIds.length ? match.joinerPlayerIds : [match.joinerId].filter(Boolean);
}

// Players who joined and then left or were removed before the start (lib/v9.js removeJoiners)
// stay hidden for good, also after the match starts with someone else, so leaving a ready check
// cannot be used to peek. Not from themselves, and not once they are back in the match.
function formerJoiners(match, viewer) {
  const now = new Set([...sidePlayers(match, 'creator'), ...sidePlayers(match, 'joiner')]);
  return (Array.isArray(match.formerJoinerIds) ? match.formerJoinerIds : []).filter((uid) => uid && uid !== viewer?.id && !now.has(uid));
}

// The players this viewer may not see: the other side when the viewer plays in the match,
// everybody when they are only looking at it.
function hiddenIds(db, match, viewer) {
  if (!hidingEnabled(db) || !match || viewer?.isAdmin) return new Set();
  const former = formerJoiners(match, viewer);
  if (!hiddenMatch(db, match)) return new Set(former);
  const creators = sidePlayers(match, 'creator'), joiners = sidePlayers(match, 'joiner');
  const vid = viewer?.id;
  if (vid && creators.includes(vid)) return new Set([...joiners, ...former]);
  if (vid && joiners.includes(vid)) return new Set([...creators, ...former]);
  return new Set([...creators, ...joiners, ...former]);
}

function isHidden(db, match, viewer, userId) {
  return Boolean(userId) && hiddenIds(db, match, viewer).has(userId);
}

// Players in the match see "Opponent" (or "Opponent 1" / "Opponent 2" in a 2v2). Spectators
// see which side someone is on ("Creator" / "Joiner", "Creator 1" ...), so chat and events can
// still be told apart. Always the same label per player and viewer.
function alias(match, userId, viewer = null) {
  const creators = sidePlayers(match, 'creator'), joiners = sidePlayers(match, 'joiner');
  const onCreator = creators.includes(userId), side = onCreator ? creators : joiners;
  const vid = viewer?.id, playing = Boolean(vid) && (creators.includes(vid) || joiners.includes(vid));
  const base = playing || !viewer ? 'Opponent' : onCreator ? 'Creator' : 'Joiner';
  // A player who left before the start is no longer on a side: no number.
  return side.length > 1 && side.includes(userId) ? base + ' ' + (side.indexOf(userId) + 1) : base;
}

// Replaces every @username of a hidden player in a piece of text (match events, staff-call
// banners, notification text) with @Opponent.
function maskText(db, match, viewer, text) {
  return textMasker(db, match, viewer)(text);
}

// maskText for many lines of one match and viewer: the names and pattern are built once, on the
// first line that has an @ (performance, October 2026).
function textMasker(db, match, viewer) {
  let replace = null;
  return (text) => {
    const out = String(text ?? '');
    if (!out.includes('@')) return out;
    if (!replace) replace = maskPattern(db, match, viewer);
    return replace(out);
  };
}

function maskPattern(db, match, viewer) {
  const hidden = hiddenIds(db, match, viewer);
  // Events keep the name a player had when they were written. Earlier names of the match's
  // players become their current username (their Roblox username), and hidden players become
  // "Opponent", in one pass.
  const players = new Set([...sidePlayers(match, 'creator'), ...sidePlayers(match, 'joiner')]);
  const byName = new Map();
  // Only these few players, from the player index instead of a scan of every player (performance,
  // October 2026). A name two of them share goes to the one first in db.users, as before.
  const { userById } = require('./store');
  const at = (u) => (db.users || []).indexOf(u);
  for (const u of [...new Set([...players, ...hidden])].map((uid) => userById(db, uid)).filter(Boolean)) {
    for (const n of [u.username, ...(Array.isArray(u.previousUsernames) ? u.previousUsernames.map((p) => p && p.username) : [])]) {
      const k = n ? String(n).toLowerCase() : '', had = k && byName.get(k);
      if (k && (!had || (had !== u && at(u) < at(had)))) byName.set(k, u);
    }
  }
  if (!byName.size) return (out) => out;
  const pattern = new RegExp('@(' + [...byName.keys()].sort((x, y) => y.length - x.length).map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|') + ')(?![A-Za-z0-9_])', 'gi');
  return (out) => out.replace(pattern, (whole, name) => {
    const u = byName.get(name.toLowerCase());
    if (!u) return whole;
    return '@' + (hidden.has(u.id) ? alias(match, u.id, viewer) : u.username);
  });
}

// Stable stand-ins for raw user IDs in live-update payloads.
function maskId(db, match, viewer, userId) {
  return isHidden(db, match, viewer, userId) ? 'hidden:' + alias(match, userId, viewer).toLowerCase().replace(/\s+/g, '') : userId;
}

// What the match room compares to decide whether to reload. Built in one place so the page
// and the /live endpoint always produce the same key, with hidden players' IDs masked.
function canSeeServerLink(match, viewer) {
  if (!viewer) return false;
  if (viewer.isAdmin) return true;
  return [match.creatorId, match.joinerId, ...(match.creatorPlayerIds || []), ...(match.joinerPlayerIds || [])].includes(viewer.id);
}
function liveControls(db, match, viewer) {
  const round = Number(match.evidenceRound || 1);
  const ids = (list) => [...(list || [])].map((uid) => maskId(db, match, viewer, uid)).sort();
  const call = match.staffCall && match.staffCall.open ? match.staffCall : null;
  return {
    status: String(match.status || ''),
    ready: ids(match.readyUserIds),
    reports: Number((match.reports || []).length),
    evidenceRound: round,
    evidenceCount: (match.evidence || []).filter((e) => Number(e.round || 1) === round).length,
    cancelVotes: ids(match.cancelVotes),
    joinerPlayerIds: ids(match.joinerPlayerIds),
    resultAvailableAt: match.resultAvailableAt || null,
    disputeDeadlineAt: match.disputeDeadlineAt || null,
    disputePausedAt: match.disputePausedAt || null,
    // The private server link (its invitation code) only for the match's players and staff;
    // anyone else allowed to watch only learns that a link exists.
    hostServerUrl: canSeeServerLink(match, viewer) ? match.hostServerUrl || null : null,
    hostServerPosted: match.hostServerUrl ? String(match.hostServerSetAt || 'yes') : null,
    nextVotes: match.nextVotes ? { rematch: ids(match.nextVotes.rematch), double: ids(match.nextVotes.double) } : null,
    nextMatchId: match.nextMatchId || null,
    covered: Object.keys(match.coveredBy || {}).length,
    staffCallOpen: Boolean(call),
    staffUserId: call?.staffUserId || null,
    // The staff case (lib/disputes.js): status, owner, proof sent this round and rematch votes.
    case: match.case ? { status: match.case.status, owner: Boolean(match.case.ownerId), proof: (match.case.evidence || []).filter((e) => Number(e.round || 1) === round).map((e) => e.side).sort().join(','), votes: match.case.rematch ? Object.keys(match.case.rematch.votes || {}).sort().join(',') + (match.case.rematch.closedAt ? ':closed' : '') : '', rematchRound: Number(match.rematchRound || 0) } : null,
    noShowClaim: match.noShowClaim ? { by: maskId(db, match, viewer, match.noShowClaim.byUserId), at: match.noShowClaim.at, answeredAt: match.noShowClaim.answeredAt || null } : null
  };
}

module.exports = { liveControls, canSeeServerLink, hidingEnabled, hiddenMatch, hiddenIds, isHidden, alias, maskText, textMasker, maskId, sidePlayers };
