// Match Results & Dispute Management (owner rules, October 2026).
//
// One case per match (match.case), reused for every problem the match has, so there are never
// duplicate cases. A case is opened when:
//   - nobody reported a result 25 minutes after the match started   (kind 'no_result')
//   - both team hosts reported Victory                              (kind 'dispute')
//   - both team hosts reported Defeat                               (kind 'both_defeat')
//   - the result deadline passed while a staff call was open        (kind 'staff_call')
// Nothing here decides a match on its own: only player results that agree (or an unanswered result
// after its deadline, handled in lib/v9.js) and staff decisions do. One exception ends a match
// without a winner: no result at all and no staff decision 24 hours after the no-result case
// (NO_RESULT_END_MS) is a no contest, every entry returned, no fee. Every timer is
// a timestamp stored on the match, checked by the server tick (applyDeadlines), so all of them
// survive restarts.
//
// Statuses (Admin → Match Disputes): pending (nobody owns it), active (someone owns it),
// mod_required (higher authority needed), rematch (waiting for the rematch vote), resolved.
// `important` marks IMPORTANT — MUST REVIEW: nobody claimed the case within 5 minutes.
//
// Roles (lib/roles.js): Staff (rank 1) < Moderator (rank 2) < Admin (rank 3). Everyone needs the
// "Match decisions" (disputes) permission. One decision owner at a time; Moderators and Admins can
// join (as helpers) or take over (become the decision owner). Nobody is ever removed from chat.
const { id, now, notify, audit } = require('./store');
const roles = require('./roles');

const MIN = 60000;
const RESULT_WAIT_MS = 5 * MIN;      // the other host's time to report after the first result
const VIP_RESULT_WAIT_MS = 3 * MIN;  // ... when anyone in the match has VIP
const NO_RESULT_MS = 25 * MIN;       // no result at all since the match started
const NO_RESULT_END_MS = 24 * 60 * MIN; // ... and still none, with no staff decision, this long after that: no contest (not tournament matches)
const CLAIM_MS = 5 * MIN;            // unclaimed this long → IMPORTANT — MUST REVIEW
const PROOF_MS = 5 * MIN;            // proof time after both hosts claim Victory
const VOTE_MS = 5 * MIN;             // rematch vote time
const STAFF_AWAY_MS = 10 * MIN;      // the decision owner is gone this long → released
const JOIN_MS = 7 * MIN;             // the existing join time on the host server ("By Time")
// The message every match start writes once (owner's wording, October 2026): Ready by all
// (lib/v9.js) and a tournament match that starts right away (lib/tournaments.js).
const START_MESSAGE = 'The match has started. You have 7 minutes to join the host\'s Roblox server. Failure to join within this period may result in a forfeit after staff review.';

const OPEN = (c) => Boolean(c && c.status !== 'resolved');
const KIND_LABELS = { no_result: 'No result after 25 minutes', dispute: 'Both teams reported Victory', both_defeat: 'Both teams reported Defeat', staff_call: 'Staff were called before the result deadline', review: 'Waiting for a staff decision', no_show: 'Tournament no-show claim not answered' };
const STATUS_LABELS = { pending: 'Pending', active: 'Active', mod_required: 'Moderator Required', rematch: 'Rematch Required', resolved: 'Resolved' };
const QUICK = {
  submit_proof: ['Submit Proof', 'Submit Proof: send your proof here (screenshots, videos or a Streamable link).'],
  under_review: ['Proof Under Review', 'Proof Under Review: staff are checking the evidence. Please wait.'],
  rematch_required: ['Rematch Required', 'Rematch Required: the proof is not enough to decide this match.'],
  vote: ['Please Vote Continue or Refuse', 'Please Vote Continue or Refuse for the rematch.'],
  mod_required: ['Moderator Investigation Required', 'Moderator Investigation Required: a moderator will join this case.'],
  resolved: ['Dispute Resolved', 'Dispute Resolved: staff made the final decision.']
};

// Helpers from lib/v9.js (chat messages, system events, settle, refund), set once at start-up.
let H = null;
function use(helpers) { H = helpers; }

const ms = (iso) => Date.parse(iso || 0) || 0;
const iso = (t) => new Date(t).toISOString();
const userOf = (db, uid) => (db.users || []).find((u) => u.id === uid) || null;
const nameOf = (db, uid) => '@' + (userOf(db, uid)?.username || 'staff');
function sides(m) { return { creator: H.sideIds(m, 'creator'), joiner: H.sideIds(m, 'joiner') }; }
function sideOf(m, uid) { const s = sides(m); return s.creator.includes(uid) ? 'creator' : s.joiner.includes(uid) ? 'joiner' : null; }
const hostOf = (m, side) => (side === 'creator' ? m.creatorId : m.joinerId);
function anyVip(db, m, nowMs = Date.now()) {
  const shop = require('./shop');
  return H.matchPlayerIds(m).some((uid) => shop.isVip(userOf(db, uid), nowMs));
}
// Time the other host has to report after the first result: 5 minutes, 3 if anyone has VIP.
function resultWaitMs(db, m, nowMs = Date.now()) { return anyVip(db, m, nowMs) ? VIP_RESULT_WAIT_MS : RESULT_WAIT_MS; }

// Who works on cases: staff with the "Match decisions" permission.
function eligible(db, u) { return Boolean(u && !u.bannedAt && roles.isStaff(u) && roles.can(db, u, 'disputes')); }
function caseStaff(db) { return roles.staffWith(db, 'disputes').filter((u) => !u.bannedAt); }
function higherStaff(db) { return caseStaff(db).filter((u) => roles.rankOf(u) >= 2); }

function log(c, type, text, byUserId = null) {
  c.log = Array.isArray(c.log) ? c.log : [];
  c.log.push({ id: id('dlg'), at: now(), type, text: String(text).slice(0, 500), byUserId: byUserId || null });
  if (c.log.length > 400) c.log = c.log.slice(-400);
}
function tell(db, list, type, title, text, href, exceptId = null) {
  const seen = new Set();
  for (const u of list) { const uid = typeof u === 'string' ? u : u?.id; if (!uid || uid === exceptId || seen.has(uid)) continue; seen.add(uid); notify(db, uid, type, title, text, href); }
}
const caseHref = (m) => '/admin/disputes/' + m.id;
const roomHref = (m) => '/matches/' + m.id;
// The decision owner, or every case staff member when nobody owns the case.
function caseTeam(db, c) { const owner = c.ownerId && userOf(db, c.ownerId); return owner ? [owner, ...(c.participants || []).map((uid) => userOf(db, uid)).filter(Boolean)] : caseStaff(db); }

// ---------- opening a case (never twice for one match) ----------
function openCase(db, m, kind, byUserId = null, nowMs = Date.now()) {
  let c = m.case;
  const wasOpen = OPEN(c);
  if (wasOpen) {
    // Same case, new problem (for example a dispute after a rematch): logged and announced again.
    c.kinds = [...new Set([...(c.kinds || [c.kind]), kind])];
    c.kind = kind;
    c.awaitingRematchResult = false;
    log(c, 'case_updated', 'Case updated: ' + KIND_LABELS[kind] + (m.rematchRound ? ' (after rematch ' + m.rematchRound + ')' : '') + '.', byUserId);
  } else {
    const previous = c && !OPEN(c) ? { ...c } : null;
    c = m.case = { id: c?.id || id('dsp'), matchId: m.id, kind, kinds: [kind], status: 'pending', openedAt: iso(nowMs), claimDeadlineAt: iso(nowMs + CLAIM_MS), important: false, ownerId: null, participants: [], evidence: c?.evidence || [], penalties: c?.penalties || [], log: c?.log || [], history: [...(c?.history || []), ...(previous ? [{ kind: previous.kind, decision: previous.decision || null, resolvedAt: previous.resolvedAt || null }] : [])] };
    log(c, 'case_opened', kind === 'no_result' ? 'Match reported for investigation: no result 25 minutes after the start.' : 'Dispute created: ' + KIND_LABELS[kind] + '.', byUserId);
  }
  if (c.ownerId) c.status = ['pending', 'rematch'].includes(c.status) ? 'active' : c.status;
  else { c.status = 'pending'; c.claimDeadlineAt = iso(nowMs + CLAIM_MS); c.important = false; }
  const title = kind === 'dispute' ? 'Match dispute: both reported Victory' : kind === 'both_defeat' ? 'Both teams reported Defeat' : kind === 'no_result' ? 'No result after 25 minutes' : kind === 'no_show' ? 'Tournament no-show claim needs a decision' : 'Match needs a staff decision';
  if (c.ownerId) tell(db, caseTeam(db, c), 'staff_dispute', title, 'Match ' + m.id + ': ' + KIND_LABELS[kind] + '.', caseHref(m), byUserId);
  else tell(db, caseStaff(db), 'staff_dispute', title, 'Match ' + m.id + ' needs staff. Claim it in Admin → Match Disputes.', caseHref(m), byUserId);
  audit(db, { actorUserId: byUserId, action: 'dispute_case_opened', targetType: 'match', targetId: m.id, after: { caseId: c.id, kind } });
  return c;
}

// ---------- ownership ----------
// Tournament matches: staff who play in the tournament (an entrant, a teammate or a reserve)
// leave all of its matches to another staff member, as on the tournament page (staffConflict).
function tournamentConflict(db, actor, m) {
  if (!m || !m.tournamentId || !actor) return '';
  const t = (db.tournaments || []).find((x) => x.id === m.tournamentId);
  return t ? require('./tournaments').staffConflict(db, t, actor, [], 'decide its matches') : '';
}
const OWN_FAVOUR = 'You play in this match, so you cannot give your own side the win. Give the win to the other side, choose no contest, or ask another staff member.';
function decisionProblem(db, actor, m) {
  if (!eligible(db, actor)) return 'You need the Match decisions permission.';
  if (H.matchPlayerIds(m).includes(actor.id) && !roles.isOwner(actor)) return 'You cannot handle a match you play in.';
  const inTournament = tournamentConflict(db, actor, m); if (inTournament) return inTournament;
  if (H.matchPlayerIds(m).some((uid) => uid !== actor.id && !roles.canActOn(actor, userOf(db, uid)))) return 'A player in this match is ranked the same as you or higher. Ask a higher-ranked staff member.';
  return '';
}
function claim(db, actor, m) {
  const c = m.case;
  if (!OPEN(c)) return { error: 'There is no open case for this match.' };
  const problem = decisionProblem(db, actor, m); if (problem) return { error: problem };
  if (c.ownerId === actor.id) return { ok: true, already: true };
  if (c.ownerId) return { error: 'This case is already claimed by ' + nameOf(db, c.ownerId) + '. A Moderator or Admin can join or take over.' };
  const wasImportant = c.important;
  c.ownerId = actor.id; c.ownerAssignedAt = now(); c.ownerLastActiveAt = now(); c.important = false;
  c.participants = [...new Set([...(c.participants || []), actor.id])];
  if (c.status === 'pending') c.status = 'active';
  log(c, 'claimed', nameOf(db, actor.id) + ' claimed the case' + (wasImportant ? ' (it was IMPORTANT — MUST REVIEW).' : '.'), actor.id);
  H.addSystem(m, (roles.ROLE_LABELS[roles.roleOf(actor)] || 'Staff') + ' ' + nameOf(db, actor.id) + ' is now handling this match.', 'staff_join', actor.id);
  tell(db, H.matchPlayerIds(m), 'match_dispute', 'Staff are reviewing your match', nameOf(db, actor.id) + ' is now handling your match.', roomHref(m));
  audit(db, { actorUserId: actor.id, action: 'dispute_claimed', targetType: 'match', targetId: m.id, after: { caseId: c.id } });
  return { ok: true };
}
// Moderators and Admins join an investigation as helpers; the decision owner stays.
function join(db, actor, m) {
  const c = m.case;
  if (!OPEN(c)) return { error: 'There is no open case for this match.' };
  const problem = decisionProblem(db, actor, m); if (problem) return { error: problem };
  if (roles.rankOf(actor) < 2) return { error: 'Only Moderators and Admins can join a case someone else owns.' };
  if (!c.ownerId) return claim(db, actor, m);
  if ((c.participants || []).includes(actor.id)) return { ok: true, already: true };
  c.participants = [...new Set([...(c.participants || []), actor.id])];
  if (c.status === 'mod_required') c.status = 'active';
  c.modJoinedAt = c.modJoinedAt || now();
  log(c, 'joined', nameOf(db, actor.id) + ' (' + roles.ROLE_LABELS[roles.roleOf(actor)] + ') joined the investigation. ' + nameOf(db, c.ownerId) + ' keeps the decision.', actor.id);
  H.addSystem(m, roles.ROLE_LABELS[roles.roleOf(actor)] + ' ' + nameOf(db, actor.id) + ' joined the investigation.', 'staff_join', actor.id);
  tell(db, [c.ownerId], 'staff_dispute', 'A ' + roles.ROLE_LABELS[roles.roleOf(actor)] + ' joined your case', nameOf(db, actor.id) + ' joined match ' + m.id + '.', caseHref(m));
  audit(db, { actorUserId: actor.id, action: 'dispute_joined', targetType: 'match', targetId: m.id, after: { caseId: c.id, ownerId: c.ownerId } });
  return { ok: true };
}
// A higher-ranked Moderator or Admin becomes the decision owner. The previous owner stays in the
// case (and in the chat) as a helper.
function takeOver(db, actor, m) {
  const c = m.case;
  if (!OPEN(c)) return { error: 'There is no open case for this match.' };
  const problem = decisionProblem(db, actor, m); if (problem) return { error: problem };
  if (!c.ownerId) return claim(db, actor, m);
  if (c.ownerId === actor.id) return { ok: true, already: true };
  const owner = userOf(db, c.ownerId);
  if (roles.rankOf(actor) < 2 || roles.rankOf(actor) <= roles.rankOf(owner)) return { error: 'Only a higher-ranked Moderator or Admin can take over this case.' };
  const previous = c.ownerId;
  c.ownerId = actor.id; c.ownerAssignedAt = now(); c.ownerLastActiveAt = now(); c.important = false;
  c.participants = [...new Set([...(c.participants || []), previous, actor.id])];
  if (['pending', 'mod_required'].includes(c.status)) c.status = 'active';
  c.modJoinedAt = c.modJoinedAt || now();
  log(c, 'taken_over', nameOf(db, actor.id) + ' (' + roles.ROLE_LABELS[roles.roleOf(actor)] + ') took over the decision from ' + nameOf(db, previous) + ', who stays in the case.', actor.id);
  H.addSystem(m, roles.ROLE_LABELS[roles.roleOf(actor)] + ' ' + nameOf(db, actor.id) + ' took over this investigation.', 'staff_join', actor.id);
  tell(db, [previous], 'staff_dispute', 'Case taken over', nameOf(db, actor.id) + ' now decides match ' + m.id + '. You can keep helping in the chat.', caseHref(m));
  audit(db, { actorUserId: actor.id, action: 'dispute_taken_over', targetType: 'match', targetId: m.id, before: { ownerId: previous }, after: { ownerId: actor.id } });
  return { ok: true };
}
// Let the case go back to the queue: by the owner, by someone ranked higher, or automatically when
// the owner is gone (auto). Evidence, chat and history stay.
function release(db, actor, m, { auto = false, why = '' } = {}) {
  const c = m.case;
  if (!OPEN(c) || !c.ownerId) return { error: 'Nobody owns this case.' };
  const owner = userOf(db, c.ownerId);
  if (!auto) {
    if (!eligible(db, actor)) return { error: 'You need the Match decisions permission.' };
    if (actor.id !== c.ownerId && !(roles.rankOf(actor) > roles.rankOf(owner))) return { error: 'Only the owner of the case or a higher-ranked Moderator or Admin can release it.' };
  }
  const previous = c.ownerId, nowMs = Date.now();
  c.ownerId = null; c.ownerAssignedAt = null; c.releasedAt = now();
  if (c.status === 'active') c.status = 'pending';
  c.claimDeadlineAt = iso(nowMs + CLAIM_MS); c.important = false;
  if (auto) {
    log(c, 'staff_unavailable', nameOf(db, previous) + ' became unavailable' + (why ? ' (' + why + ')' : '') + '. The case is open for another staff member.', null);
    tell(db, caseStaff(db), 'staff_dispute_urgent', 'Urgent: a case needs a new staff member', 'The staff member handling match ' + m.id + ' is unavailable. Claim it in Admin → Match Disputes.', caseHref(m));
  } else {
    log(c, 'released', nameOf(db, actor.id) + ' released the case' + (actor.id !== previous ? ' (it was owned by ' + nameOf(db, previous) + ')' : '') + '.', actor.id);
    tell(db, caseStaff(db), 'staff_dispute', 'A case was released', 'Match ' + m.id + ' needs a staff member.', caseHref(m), actor.id);
  }
  audit(db, { actorUserId: auto ? null : actor.id, action: auto ? 'dispute_owner_unavailable' : 'dispute_released', targetType: 'match', targetId: m.id, before: { ownerId: previous } });
  return { ok: true };
}
// Before a staff decision: the actor must own the case, may claim an unowned one, or (when ranked
// higher than the owner) takes it over first.
function ensureDecider(db, actor, m) {
  const c = m.case;
  const inTournament = tournamentConflict(db, actor, m); if (inTournament) return { error: inTournament };
  if (!OPEN(c)) return { ok: true };
  if (c.ownerId === actor.id) { c.ownerLastActiveAt = now(); return { ok: true }; }
  if (!c.ownerId) return claim(db, actor, m);
  const owner = userOf(db, c.ownerId);
  if (roles.rankOf(actor) >= 2 && roles.rankOf(actor) > roles.rankOf(owner)) return takeOver(db, actor, m);
  return { error: 'This case is handled by ' + nameOf(db, c.ownerId) + '. Only they decide it, unless a higher-ranked Moderator or Admin takes over.' };
}
function touch(m, actor) { const c = m.case; if (OPEN(c) && c.ownerId === actor.id) c.ownerLastActiveAt = now(); }

// ---------- Moderator help and quick messages ----------
function requestModerator(db, actor, m) {
  const c = m.case;
  if (!OPEN(c)) return { error: 'There is no open case for this match.' };
  if (!eligible(db, actor)) return { error: 'You need the Match decisions permission.' };
  if (c.status === 'mod_required') return { ok: true, already: true };
  c.status = 'mod_required'; c.modRequestedAt = now(); c.modRequestedBy = actor.id;
  if (c.ownerId === actor.id) c.ownerLastActiveAt = now();
  log(c, 'mod_requested', nameOf(db, actor.id) + ' requested a Moderator.', actor.id);
  tell(db, higherStaff(db), 'staff_dispute_mod', 'Moderator needed', nameOf(db, actor.id) + ' needs a Moderator for match ' + m.id + '.', caseHref(m), actor.id);
  audit(db, { actorUserId: actor.id, action: 'dispute_moderator_requested', targetType: 'match', targetId: m.id });
  return { ok: true };
}
function quickMessage(db, actor, m, key) {
  const q = QUICK[key];
  if (!q) return { error: 'Choose a message.' };
  if (!eligible(db, actor) || H.matchPlayerIds(m).includes(actor.id)) return { error: 'Only staff handling this match can send staff messages.' };
  H.message(m, actor.id, q[1], true);
  if (OPEN(m.case)) { touch(m, actor); log(m.case, 'quick_message', nameOf(db, actor.id) + ' sent "' + q[0] + '".', actor.id); }
  tell(db, H.matchPlayerIds(m), 'match_chat', 'Staff message in your match', q[1], roomHref(m));
  if (key === 'mod_required' && OPEN(m.case)) requestModerator(db, actor, m);
  return { ok: true };
}

// ---------- evidence (posted in the match chat) ----------
const LINK = /https?:\/\/\S+/i;
function recordEvidence(db, m, user, msg) {
  const c = m.case;
  if (!OPEN(c)) return false;
  const side = sideOf(m, user.id);
  if (!side) return false;
  const files = Array.isArray(msg.attachments) ? msg.attachments : [];
  const link = (String(msg.content || '').match(LINK) || [])[0] || null;
  if (!files.length && !link) return false;
  const round = Number(m.evidenceRound || 1);
  const late = Boolean(m.disputeDeadlineAt && !m.disputePausedAt && Date.now() > ms(m.disputeDeadlineAt));
  const items = files.map((f) => ({ kind: f.kind, url: f.url, name: f.name })).concat(link ? [{ kind: /streamable\.com/i.test(link) ? 'streamable' : 'link', url: link }] : []);
  c.evidence = Array.isArray(c.evidence) ? c.evidence : [];
  for (const it of items) c.evidence.push({ id: id('evd'), userId: user.id, side, round, messageId: msg.id, ...it, late, at: now() });
  log(c, 'evidence', nameOf(db, user.id) + ' (' + (side === 'creator' ? 'Team A' : 'Team B') + ') submitted evidence: ' + items.map((x) => x.kind).join(', ') + (late ? ' (after the proof deadline)' : '') + '.', user.id);
  if (c.ownerId) tell(db, [c.ownerId], 'staff_dispute', 'New evidence', 'Evidence was added to match ' + m.id + '.', caseHref(m));
  return true;
}
function evidenceSides(c, round) {
  const got = new Set((c.evidence || []).filter((e) => Number(e.round || 1) === round && !e.late).map((e) => e.side));
  return { creator: got.has('creator'), joiner: got.has('joiner') };
}

// ---------- rematch ----------
function requireRematch(db, actor, m, reason) {
  const c = m.case;
  if (!OPEN(c)) return { error: 'There is no open case for this match.' };
  const who = ensureDecider(db, actor, m); if (who.error) return who;
  const why = String(reason || '').trim().slice(0, 500);
  if (why.length < 5) return { error: 'Write a reason (5 characters or more).' };
  if (['settled', 'cancelled', 'no_contest'].includes(m.status)) return { error: 'This match is already decided.' };
  if (!m.joinerId) return { error: 'This match has no opponent.' };
  const round = Number(c.rematch?.round || 0) + 1, nowMs = Date.now();
  if (c.rematch && !c.rematch.closedAt) return { error: 'A rematch vote is already open.' };
  c.rematchHistory = [...(c.rematchHistory || []), ...(c.rematch ? [c.rematch] : [])];
  c.rematch = { round, requestedAt: iso(nowMs), requestedBy: actor.id, reason: why, deadlineAt: iso(nowMs + VOTE_MS), votes: {}, closedAt: null, outcome: null };
  c.status = 'rematch'; c.rematchReview = false;
  m.status = 'staff_review'; m.disputePausedAt = null;
  log(c, 'rematch_requested', nameOf(db, actor.id) + ' required a rematch: ' + why, actor.id);
  H.addSystem(m, 'Rematch Required. Both team hosts vote Continue or Refuse within 5 minutes.', 'rematch_required', actor.id);
  tell(db, [m.creatorId, m.joinerId], 'match_dispute', 'Rematch Required', 'Vote Continue or Refuse within 5 minutes.', roomHref(m));
  audit(db, { actorUserId: actor.id, action: 'dispute_rematch_required', targetType: 'match', targetId: m.id, after: { round, reason: why } });
  return { ok: true };
}
function voteRematch(db, user, m, vote) {
  const c = m.case, r = c?.rematch;
  if (!OPEN(c) || c.status !== 'rematch' || !r || r.closedAt) return { error: 'There is no rematch vote right now.' };
  const side = user.id === m.creatorId ? 'creator' : user.id === m.joinerId ? 'joiner' : null;
  if (!side) return { error: 'Only team hosts vote on a rematch.' };
  if (!['continue', 'refuse'].includes(vote)) return { error: 'Choose Continue or Refuse.' };
  if (Date.now() > ms(r.deadlineAt)) return { error: 'The voting time is over.' };
  if (r.votes[side]) return { error: 'You already voted.' };
  r.votes[side] = vote; r['votedAt_' + side] = now();
  log(c, 'rematch_vote', nameOf(db, user.id) + ' (' + (side === 'creator' ? 'Team A' : 'Team B') + ') voted ' + (vote === 'continue' ? 'Continue' : 'Refuse') + '.', user.id);
  H.addSystem(m, (side === 'creator' ? 'Team A' : 'Team B') + ' voted on the rematch.', 'rematch_vote', user.id);
  tell(db, [hostOf(m, side === 'creator' ? 'joiner' : 'creator'), ...caseTeam(db, c).map((u) => u.id)], c.ownerId ? 'staff_dispute' : 'match_dispute', 'Rematch vote submitted', (side === 'creator' ? 'Team A' : 'Team B') + ' voted in match ' + m.id + '.', roomHref(m), user.id);
  if (r.votes.creator && r.votes.joiner) closeVote(db, m, c, Date.now());
  return { ok: true };
}
function closeVote(db, m, c, nowMs) {
  const r = c.rematch, v = r.votes;
  r.closedAt = iso(nowMs);
  if (v.creator === 'continue' && v.joiner === 'continue') { r.outcome = 'rematch'; startRematch(db, m, c); return; }
  if ((v.creator === 'continue') !== (v.joiner === 'continue') && v.creator && v.joiner) {
    const winSide = v.creator === 'continue' ? 'creator' : 'joiner';
    r.outcome = 'won_by_time_' + winSide;
    c.decision = { outcome: winSide === 'creator' ? 'award_creator' : 'award_joiner', method: 'time', reason: 'The other team refused the rematch', byUserId: null, at: now() };
    log(c, 'rematch_result', (winSide === 'creator' ? 'Team A' : 'Team B') + ' wins By Time: the other team refused the rematch.', null);
    H.settle(db, m, hostOf(m, winSide), 'rematch-refused', 'Won By Time: the other team refused the rematch');
    reconcile(db, m);
    return;
  }
  // Both refused, or a team did not vote: staff decide (silence is never counted as Refuse).
  r.outcome = v.creator && v.joiner ? 'both_refused' : 'no_vote';
  c.status = 'active';
  if (!c.ownerId) c.status = 'pending';
  const text = r.outcome === 'both_refused' ? 'Both teams refused the rematch. Staff will decide.' : 'The rematch voting time is over' + (v.creator || v.joiner ? ' (one team did not vote)' : ' (no team voted)') + '. Staff will investigate.';
  log(c, r.outcome === 'both_refused' ? 'rematch_refused' : 'rematch_vote_expired', text, null);
  H.addSystem(m, text, 'rematch_closed');
  tell(db, caseTeam(db, c), 'staff_dispute_urgent', r.outcome === 'both_refused' ? 'Both teams refused the rematch' : 'Rematch vote expired', 'Match ' + m.id + ': ' + text, caseHref(m));
  tell(db, [m.creatorId, m.joinerId], 'match_dispute', r.outcome === 'both_refused' ? 'Rematch refused' : 'Voting time is over', text, roomHref(m));
}
// Same match, no new entry: the locked prize pool stays where it is, the result rules start again.
function startRematch(db, m, c) {
  const nowMs = Date.now();
  m.status = 'active';
  m.startedAt = iso(nowMs);
  m.resultAvailableAt = iso(nowMs + Number(db.settings?.resultDelaySeconds || 120) * 1000);
  m.resultSubmissionDeadlineAt = null;
  m.reports = []; m.reportAnswerBy = null; m.finalScore = null; m.noResultEndsAt = null;
  m.disputeDeadlineAt = null; m.disputePausedAt = null;
  m.evidenceRound = Number(m.evidenceRound || 1) + 1;
  m.rematchRound = Number(m.rematchRound || 0) + 1;
  m.cancelVotes = [];
  c.status = c.ownerId ? 'active' : 'pending';
  c.awaitingRematchResult = true;
  log(c, 'rematch_started', 'Both teams chose Continue. Rematch ' + m.rematchRound + ' started (no new entry; the prize stays locked).', null);
  H.addSystem(m, 'Both teams chose Continue. The rematch has started: play again and report the result. No new entry is charged.', 'rematch_started');
  tell(db, H.matchPlayerIds(m), 'match_dispute', 'Rematch started', 'Play again and report the result. No new entry.', roomHref(m));
}

// ---------- staff decision, penalties ----------
function resolve(db, actor, m, outcome, reason) {
  const c = m.case;
  const why = String(reason || '').trim().slice(0, 500);
  if (why.length < 5) return { error: 'Write the reason for the decision (5 characters or more).' };
  if (!['award_creator', 'award_joiner', 'no_contest'].includes(outcome)) return { error: 'Choose a decision.' };
  if (['settled', 'cancelled', 'no_contest'].includes(m.status)) return { error: 'This match is already decided.' };
  if (['waiting', 'ready'].includes(m.status)) return { error: 'This match has not started yet.' };
  const problem = decisionProblem(db, actor, m); if (problem) return { error: problem };
  // Only the owner can handle a match they play in (nobody ranks above the owner), and never in
  // their own favour: a win for the other side or no contest (policy review, October 2026).
  if (sideOf(m, actor.id) && outcome === 'award_' + sideOf(m, actor.id)) return { error: OWN_FAVOUR };
  const who = ensureDecider(db, actor, m); if (who.error) return who;
  if (OPEN(c)) c.decision = { outcome, reason: why, byUserId: actor.id, at: now() };
  const ok = outcome === 'no_contest' ? H.refund(db, m, 'No contest: ' + why, 'no_contest') : H.settle(db, m, outcome === 'award_creator' ? m.creatorId : m.joinerId, 'staff', why);
  if (!ok) { if (OPEN(c)) delete c.decision; return { error: 'The decision could not be applied.' }; }
  audit(db, { actorUserId: actor.id, action: 'dispute_resolved', targetType: 'match', targetId: m.id, after: { outcome, reason: why } });
  reconcile(db, m);
  return { ok: true };
}
const PENALTIES = { warning: ['warning', 0, 'chat_restrict'], restricted: ['restricted', 24, 'suspend_ban'] };
function penalize(db, actor, m, targetId, kind, reason) {
  const p = PENALTIES[kind];
  if (!p) return { error: 'Choose a penalty.' };
  if (!eligible(db, actor)) return { error: 'You need the Match decisions permission.' };
  const problem = decisionProblem(db, actor, m); if (problem) return { error: problem };
  if (sideOf(m, actor.id)) return { error: 'You cannot penalise players in a match you play in.' };
  if (!roles.can(db, actor, p[2])) return { error: 'Your role does not include this penalty.' };
  if (!H.matchPlayerIds(m).includes(targetId)) return { error: 'Choose a player from this match.' };
  const target = userOf(db, targetId);
  const r = require('./moderation').setStanding(db, actor, target, { standing: p[0], reason: String(reason || '').trim(), durationHours: p[1] });
  if (r.error) return r;
  const c = m.case || null;
  if (c) {
    c.penalties = [...(c.penalties || []), { userId: targetId, action: kind, reason: String(reason).trim().slice(0, 500), byUserId: actor.id, at: now() }];
    log(c, 'penalty', nameOf(db, actor.id) + ' issued a ' + (kind === 'warning' ? 'warning' : '24-hour restriction') + ' to ' + nameOf(db, targetId) + ': ' + String(reason).trim().slice(0, 200), actor.id);
  }
  return { ok: true };
}

// ---------- a decided match closes its case (any path: results, staff, owner, tournament tools) ----------
function reconcile(db, m) {
  const c = m.case;
  if (!OPEN(c) || !['settled', 'cancelled', 'no_contest'].includes(m.status)) return false;
  c.status = 'resolved'; c.resolvedAt = now(); c.important = false;
  if (!c.decision) c.decision = { outcome: m.status === 'settled' ? (m.winnerId === m.creatorId ? 'award_creator' : 'award_joiner') : 'no_contest', reason: m.status === 'settled' ? 'Decided by ' + (m.settledBy === 'players' ? 'matching team results' : m.settledBy === 'no-response' ? 'an unanswered result after its deadline' : String(m.settledBy || 'the result process')) : (m.cancelReason || 'Cancelled'), byUserId: null, at: now() };
  const winnerText = m.status === 'settled' ? (m.winnerId === m.creatorId ? 'Team A' : 'Team B') + ' wins' : 'No contest (entries returned)';
  log(c, 'decision', 'Final decision: ' + winnerText + '. Reason: ' + c.decision.reason, c.decision.byUserId);
  if (m.status === 'settled' && (Number(m.prizeCents || 0) > 0 || m.cashSettledAt)) log(c, 'prize_released', 'Prize released to the winner' + (m.cashSettledAt ? ' (Real Money goes on the usual hold)' : '') + '.', null);
  if (m.status !== 'settled' && !m.free) log(c, 'prize_released', 'Entries returned to the players.', null);
  log(c, 'resolved', 'Case resolved.', c.decision.byUserId);
  tell(db, caseTeam(db, c), 'staff_dispute', 'Case resolved', 'Match ' + m.id + ': ' + winnerText + '.', caseHref(m), c.decision.byUserId);
  tell(db, H.matchPlayerIds(m), 'match_dispute', 'Match decided', winnerText + '. Reason: ' + c.decision.reason, roomHref(m));
  return true;
}

// ---------- timers (server tick; also run when the match page or a route loads) ----------
function lastActive(db, uid) {
  let t = 0;
  for (const s of db.sessions || []) if (s.userId === uid) t = Math.max(t, ms(s.presentAt), ms(s.lastSeenAt));
  return t;
}
function tick(db, m, nowMs = Date.now()) {
  let changed = false;
  if (reconcile(db, m)) changed = true;
  const c = m.case;
  // 25 minutes after the match started and no host reported anything: a case for staff. The match
  // keeps going (players may still be playing) and results still count.
  if (m.status === 'active' && !(m.reports || []).length && m.startedAt && nowMs - ms(m.startedAt) >= NO_RESULT_MS) {
    if (!OPEN(c)) { openCase(db, m, 'no_result', null, nowMs); H.addSystem(m, 'No result yet after 25 minutes. Staff have been notified; you can still report your result.', 'no_result'); changed = true; }
    else if (c.awaitingRematchResult && c.noResultRound !== Number(m.rematchRound || 0)) {
      c.noResultRound = Number(m.rematchRound || 0);
      log(c, 'no_result', 'No result 25 minutes after rematch ' + c.noResultRound + ' started.', null);
      tell(db, caseTeam(db, c), 'staff_dispute', 'No rematch result yet', 'Match ' + m.id + ': no result 25 minutes after the rematch started.', caseHref(m));
      changed = true;
    }
    // Still no result and no staff decision 24 hours after the no-result case: no contest, every
    // entry returned, no fee, never a win. Tournament matches wait for staff (their own rules).
    if (!(m.tournamentId || m.source === 'tournament') && OPEN(m.case)) {
      if (!m.noResultEndsAt) {
        m.noResultEndsAt = iso(nowMs + NO_RESULT_END_MS);
        log(m.case, 'no_result_timer', 'If nobody reports a result and staff do not decide (or ask for proof) within 24 hours, the match ends as no contest and every entry is returned.', null);
        H.addSystem(m, 'If no result is reported and staff do not decide within 24 hours, this match ends as no contest and every entry is returned.', 'no_result_timer');
        changed = true;
      } else if (nowMs >= ms(m.noResultEndsAt)) {
        if (H.refund(db, m, 'No contest: no result was reported and staff did not decide within 24 hours', 'no_contest')) {
          audit(db, { action: 'match_no_result_ended', targetType: 'match', targetId: m.id, after: { noResultEndsAt: m.noResultEndsAt, caseId: m.case?.id || null } });
          return true;
        }
      }
    }
  }
  // A match already waiting for staff without a case (from before cases existed, or staff asked
  // for proof in a live match) gets one, so it shows in Admin → Match Disputes.
  if (['disputed', 'staff_review'].includes(m.status) && !OPEN(m.case)) { openCase(db, m, m.status === 'disputed' ? 'dispute' : 'review', null, nowMs); changed = true; }
  if (!OPEN(m.case)) return changed;
  const cs = m.case;
  // Unclaimed for 5 minutes: IMPORTANT — MUST REVIEW, until someone claims it.
  if (!cs.ownerId && !cs.important && nowMs >= ms(cs.claimDeadlineAt)) {
    cs.important = true; cs.importantAt = iso(nowMs);
    log(cs, 'important', 'Nobody claimed the case in 5 minutes: IMPORTANT — MUST REVIEW.', null);
    tell(db, caseStaff(db), 'staff_dispute_urgent', 'IMPORTANT — MUST REVIEW', 'Match ' + m.id + ' has waited 5 minutes without staff. Claim it now.', caseHref(m));
    changed = true;
  }
  // The decision owner is gone (no activity on TokenBlox, or no longer allowed): release it.
  if (cs.ownerId) {
    const owner = userOf(db, cs.ownerId);
    const away = !eligible(db, owner) ? 'no longer has the Match decisions permission' : nowMs - Math.max(lastActive(db, cs.ownerId), ms(cs.ownerLastActiveAt), ms(cs.ownerAssignedAt)) > STAFF_AWAY_MS ? 'inactive for 10 minutes' : '';
    if (away) { release(db, null, m, { auto: true, why: away }); changed = true; }
  }
  // Proof time over (both claimed Victory): staff take it from here. No automatic winner.
  if (m.status === 'disputed' && !m.disputePausedAt && m.disputeDeadlineAt && nowMs > ms(m.disputeDeadlineAt)) {
    const round = Number(m.evidenceRound || 1);
    if (cs.proofHandledRound !== round) {
      cs.proofHandledRound = round;
      const got = evidenceSides(cs, round);
      const summary = got.creator && got.joiner ? 'Both teams submitted proof: staff compare the evidence.' : got.creator ? 'Only Team A submitted proof: staff investigate.' : got.joiner ? 'Only Team B submitted proof: staff investigate.' : 'Neither team submitted proof: rematch review.';
      if (!got.creator && !got.joiner) cs.rematchReview = true;
      m.status = 'staff_review';
      log(cs, 'proof_expired', 'Proof timer expired. ' + summary, null);
      H.addSystem(m, 'Proof time is over. Staff are reviewing the match.', 'proof_expired');
      tell(db, caseTeam(db, cs), 'staff_dispute', 'Proof deadline passed', 'Match ' + m.id + ': ' + summary, caseHref(m));
      tell(db, [m.creatorId, m.joinerId], 'match_dispute', 'Proof time is over', 'Staff are reviewing your match.', roomHref(m));
      changed = true;
    }
  }
  // Rematch vote time over.
  if (cs.status === 'rematch' && cs.rematch && !cs.rematch.closedAt && nowMs > ms(cs.rematch.deadlineAt)) { closeVote(db, m, cs, nowMs); changed = true; }
  return changed;
}

// Counts per category, IMPORTANT first (Admin → Match Disputes and the overview).
function list(db) {
  const all = (db.matches || []).filter((m) => m.case).map((m) => ({ m, c: m.case }));
  const cat = (x) => x.c.status;
  const counts = { pending: 0, active: 0, mod_required: 0, rematch: 0, resolved: 0, important: 0 };
  for (const x of all) { counts[cat(x)] = (counts[cat(x)] || 0) + 1; if (OPEN(x.c) && x.c.important) counts.important++; }
  return { all, counts };
}

module.exports = { OWN_FAVOUR, tournamentConflict, use, OPEN, KIND_LABELS, STATUS_LABELS, QUICK, PENALTIES, RESULT_WAIT_MS, VIP_RESULT_WAIT_MS, NO_RESULT_MS, NO_RESULT_END_MS, CLAIM_MS, PROOF_MS, VOTE_MS, STAFF_AWAY_MS, JOIN_MS, START_MESSAGE, anyVip, resultWaitMs, openCase, claim, join, takeOver, release, ensureDecider, touch, requestModerator, quickMessage, recordEvidence, evidenceSides, requireRematch, voteRematch, resolve, penalize, reconcile, tick, list, sideOf, caseStaff, eligible, log };
