// Appeals (owner decisions, October 2026).
//
// Match appeals: a player can appeal a staff decision on a finished match once, within 48 hours
// of the decision (its recorded time). A different staff member reviews it: not the one who
// decided, not a player in the match, and ranked above every player (the usual rule). While an
// appeal is open the match's Real Money winnings stay on hold. An appeal that is upheld changes
// nothing; an overturned one is applied by the owner with a fresh two-step code (the result is
// changed through the ledger; held cash winnings move to the new winner). Tournament matches are
// decided on the tournament page and are not covered here.
//
// Ban appeals live in lib/banAppeals.js (owner decision, October 2026: one ban appeal system for
// Discord-server bans and blocked or suspended accounts, at /appeal). This file keeps the helpers it
// shares: blockOf (what is blocking an account now) and standingBefore (the restriction a
// suspension replaced).
const { id, now, audit, notify, addMatchEvent, matchPlayerIds } = require('./store');
const roles = require('./roles');

const MATCH_APPEAL_MS = 48 * 3600000;
const DECIDED = ['settled', 'cancelled', 'no_contest'];
const OUTCOMES = ['award_creator', 'award_joiner', 'no_contest'];
const STAFF_DECISION_ACTIONS = new Set(['staff_match_decision', 'dispute_resolved']);
const clean = (v, max) => String(v || '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').trim().slice(0, max);
const userOf = (db, uid) => (db.users || []).find((u) => u.id === uid) || null;
const at = (db, uid) => '@' + (userOf(db, uid)?.username || 'player');

// ---------------- match appeals ----------------
function outcomeOf(m) { return m.status === 'settled' ? (m.winnerId === m.creatorId ? 'award_creator' : 'award_joiner') : 'no_contest'; }
function outcomeText(o) { return o === 'award_creator' ? 'Team A wins' : o === 'award_joiner' ? 'Team B wins' : o === 'no_contest' ? 'No contest (entries returned)' : '—'; }

// The staff decision behind a finished match, or null (results the players confirmed, automatic
// results and tournament matches are not staff decisions). The time is when it was recorded.
function staffDecision(db, m) {
  if (!m || !DECIDED.includes(m.status) || m.source === 'tournament' || m.tournamentId) return null;
  const d = m.case?.decision;
  if (d && d.byUserId && d.at) return { at: d.at, byUserId: d.byUserId, outcome: outcomeOf(m) };
  const row = (db.auditLog || []).filter((e) => e.targetType === 'match' && e.targetId === m.id && STAFF_DECISION_ACTIONS.has(e.action) && e.actorUserId).pop();
  return row ? { at: row.createdAt, byUserId: row.actorUserId, outcome: outcomeOf(m) } : null;
}
const matchAppeals = (m) => (Array.isArray(m?.appeals) ? m.appeals : []);
const openMatchAppeal = (m) => matchAppeals(m).find((a) => a.status === 'open' || (a.status === 'overturned' && !a.appliedAt && !a.closedAt)) || null;
// The players' own view: '' when this player may appeal now, otherwise why not.
function matchAppealProblem(db, user, m, nowMs = Date.now()) {
  const players = matchPlayerIds(m);
  if (!user || !players.includes(user.id)) return 'Only players in this match can appeal.';
  const d = staffDecision(db, m);
  if (!d) return 'Only staff decisions can be appealed.';
  // A result changed after an appeal is final: applying it records a new decision, which must not
  // open another round (policy review, October 2026).
  if (matchAppeals(m).some((a) => a.appliedAt)) return 'This result was already changed after an appeal, so it is final.';
  // A refunded Real Money match cannot be given a winner later (lib/v9.js changeMatchDecision), and the
  // winning side must not lock the other side out by appealing first (appeals review, October 2026).
  if (m.prizeCurrency === 'USD' && m.status !== 'settled') return 'The entries of this Real Money match were returned, so it cannot be appealed here. Contact Support or email us.';
  if (m.status === 'settled' && (m.winnerPlayerIds?.length ? m.winnerPlayerIds : [m.winnerId]).includes(user.id)) return 'Only the side that did not get the win can appeal this decision.';
  if (nowMs - Date.parse(d.at) > MATCH_APPEAL_MS) return 'The 48 hours to appeal this decision have passed.';
  if (matchAppeals(m).some((a) => a.userId === user.id && a.decisionAt === d.at)) return 'You already appealed this decision.';
  if (openMatchAppeal(m)) return 'An appeal on this match is already being reviewed.';
  // Without anyone allowed to review it (for example the owner decided a match a Moderator plays
  // in), an appeal could never be decided and would hold the winnings for good.
  if (!reviewerExists(db, m, d.byUserId)) return 'No staff member can review this decision independently, so it cannot be appealed here. Contact Support or email us.';
  return '';
}
// Cash winnings of the match stay on hold while an appeal is open (lib/cash.js releaseHolds).
function freezeHolds(db, m, appealId) {
  let n = 0;
  for (const h of db.finance?.cashHolds || []) if (h.matchId === m.id && !h.releasedAt) { h.appealFrozen = appealId; n++; }
  return n;
}
function unfreezeHolds(db, m, appealId) {
  for (const h of db.finance?.cashHolds || []) if (h.matchId === m.id && h.appealFrozen === appealId) delete h.appealFrozen;
}
function fileMatchAppeal(db, user, m, text, nowMs = Date.now()) {
  const problem = matchAppealProblem(db, user, m, nowMs); if (problem) return { error: problem };
  const reason = clean(text, 1500);
  if (reason.length < 20) return { error: 'Explain the appeal in at least 20 characters (what was wrong, and links to your evidence).' };
  const d = staffDecision(db, m);
  const a = { id: id('apl'), userId: user.id, reason, createdAt: new Date(nowMs).toISOString(), decisionAt: d.at, deciderId: d.byUserId, decisionOutcome: d.outcome, status: 'open', heldCashHolds: 0 };
  m.appeals = [...matchAppeals(m), a];
  a.heldCashHolds = freezeHolds(db, m, a.id);
  addMatchEvent(m, 'appeal', at(db, user.id) + ' appealed the staff decision. A different staff member will review it.', user.id);
  audit(db, { actorUserId: user.id, action: 'match_appeal_filed', targetType: 'match', targetId: m.id, after: { appealId: a.id, decisionAt: d.at, deciderId: d.byUserId, heldCashHolds: a.heldCashHolds }, reason });
  for (const s of require('./disputes').caseStaff(db)) if (s.id !== d.byUserId && !matchPlayerIds(m).includes(s.id)) notify(db, s.id, 'staff_dispute', 'Match appeal', 'Match ' + m.id + ': ' + at(db, user.id) + ' appealed a staff decision. Review it in Admin → Appeals.', '/admin/appeals#' + a.id);
  notify(db, user.id, 'match_result', 'Appeal received', 'Your appeal on match ' + m.id + ' was received. A different staff member will review it.' + (a.heldCashHolds ? ' The match\'s Real Money winnings stay on hold until it is decided.' : ''), '/matches/' + m.id);
  return { ok: true, appeal: a };
}
// Who may review: Match decisions permission, not the one who decided, not a player in the match,
// ranked above every player in it.
function matchReviewProblem(db, staff, m, a) {
  if (!require('./disputes').eligible(db, staff)) return 'You need the Match decisions permission.';
  if (a.deciderId === staff.id) return 'You made this decision, so another staff member reviews the appeal.';
  if (matchPlayerIds(m).includes(staff.id)) return 'You play in this match, so another staff member reviews the appeal.';
  if (matchPlayerIds(m).some((uid) => !roles.canActOn(staff, userOf(db, uid)))) return 'A player in this match is ranked the same as you or higher. Ask a higher-ranked staff member.';
  return '';
}
function reviewerExists(db, m, deciderId) {
  return require('./disputes').caseStaff(db).some((s) => !matchReviewProblem(db, s, m, { deciderId }));
}
function decideMatchAppeal(db, staff, m, appealId, { verdict, newOutcome, note } = {}) {
  const a = matchAppeals(m).find((x) => x.id === appealId);
  if (!a || a.status !== 'open') return { error: 'This appeal is not waiting for a review.' };
  const problem = matchReviewProblem(db, staff, m, a); if (problem) return { error: problem };
  const why = clean(note, 1000);
  if (why.length < 10) return { error: 'Write the reason for the outcome (10 characters or more). The players see it.' };
  if (verdict === 'uphold') {
    Object.assign(a, { status: 'upheld', reviewerId: staff.id, reviewedAt: now(), reviewNote: why });
    unfreezeHolds(db, m, a.id);
  } else if (verdict === 'overturn') {
    if (!OUTCOMES.includes(newOutcome)) return { error: 'Choose the new result.' };
    if (newOutcome === outcomeOf(m)) return { error: 'That is the current result. Choose a different one, or keep the decision.' };
    Object.assign(a, { status: 'overturned', newOutcome, reviewerId: staff.id, reviewedAt: now(), reviewNote: why });
  } else return { error: 'Choose to keep or change the decision.' };
  audit(db, { actorUserId: staff.id, action: 'match_appeal_' + a.status, targetType: 'match', targetId: m.id, after: { appealId: a.id, newOutcome: a.newOutcome || null }, reason: why });
  const text = a.status === 'upheld' ? 'The appeal was reviewed and the decision stays. Reason: ' + why : 'The appeal was accepted: the result will change to "' + outcomeText(a.newOutcome) + '" once the owner applies it. Reason: ' + why;
  addMatchEvent(m, 'appeal', 'Appeal reviewed by ' + at(db, staff.id) + '. ' + text, staff.id);
  for (const uid of matchPlayerIds(m)) notify(db, uid, 'match_result', a.status === 'upheld' ? 'Appeal decided: decision kept' : 'Appeal accepted', 'Match ' + m.id + ': ' + text, '/matches/' + m.id);
  if (a.status === 'overturned') for (const o of (db.users || []).filter((u) => roles.isOwner(u))) notify(db, o.id, 'staff_dispute', 'Appeal to apply', 'Match ' + m.id + ': an appeal was accepted. Apply the new result in Admin → Appeals.', '/admin/appeals#' + a.id);
  return { ok: true, appeal: a };
}
// Owner, with a fresh two-step code (checked by the route): changes the result as the review
// decided. Token matches go through the owner's decision change; cash matches move the winnings
// still on hold (lib/cash.js reverseSettlement).
function applyMatchAppeal(db, owner, m, appealId) {
  if (!roles.isOwner(owner)) return { error: 'Only the owner applies an accepted appeal.' };
  const a = matchAppeals(m).find((x) => x.id === appealId);
  if (!a || a.status !== 'overturned' || a.appliedAt || a.closedAt) return { error: 'This appeal has nothing to apply.' };
  const r = require('./v9').changeMatchDecision(db, owner, m, a.newOutcome, 'Appeal accepted: ' + a.reviewNote, { appealId: a.id });
  if (r.error) return r;
  Object.assign(a, { appliedAt: now(), appliedBy: owner.id });
  unfreezeHolds(db, m, a.id);
  audit(db, { actorUserId: owner.id, action: 'match_appeal_applied', targetType: 'match', targetId: m.id, before: r.before, after: { appealId: a.id, ...r.after } });
  for (const uid of matchPlayerIds(m)) notify(db, uid, 'match_result', 'Match result changed after appeal', 'Match ' + m.id + ' is now "' + outcomeText(a.newOutcome) + '".', '/matches/' + m.id);
  return { ok: true, appeal: a };
}
// Owner: an accepted appeal that cannot be applied here (for example the winnings were already
// released) is closed with a reason, and the match's held winnings are freed. A balance
// correction (Admin → Finance) is the separate process for money already paid out.
// Also closes an appeal still waiting for review when nobody may review it any more (roles
// changed after it was filed), so its winnings are not held for good. The result stays.
function closeMatchAppeal(db, owner, m, appealId, note) {
  if (!roles.isOwner(owner)) return { error: 'Only the owner can close an accepted appeal without applying it.' };
  const a = matchAppeals(m).find((x) => x.id === appealId);
  const unreviewable = a && a.status === 'open' && !reviewerExists(db, m, a.deciderId);
  if (!a || a.appliedAt || a.closedAt || !(a.status === 'overturned' || unreviewable)) return { error: 'This appeal is not waiting to be applied.' };
  const why = clean(note, 500);
  if (why.length < 10) return { error: 'Write why (10 characters or more).' };
  Object.assign(a, { closedAt: now(), closedBy: owner.id, closeNote: why, ...(unreviewable ? { status: 'unreviewed' } : {}) });
  unfreezeHolds(db, m, a.id);
  audit(db, { actorUserId: owner.id, action: 'match_appeal_closed', targetType: 'match', targetId: m.id, after: { appealId: a.id, unreviewed: Boolean(unreviewable) }, reason: why });
  const text = unreviewable ? 'the appeal was closed because no staff member could review it independently; the result stays. Contact Support or email us. ' : 'the accepted appeal was closed without changing the result here. ';
  for (const uid of matchPlayerIds(m)) notify(db, uid, 'match_result', 'Appeal closed', 'Match ' + m.id + ': ' + text + why, '/matches/' + m.id);
  return { ok: true };
}

// ---------------- ban appeal helpers (lib/banAppeals.js) ----------------
// What can be appealed now: a block (ban), or a suspension (a temporary ban) that has not ended.
function blockOf(user, nowMs = Date.now()) {
  if (!user) return null;
  if (user.bannedAt) return { kind: 'ban', word: 'block', at: user.bannedAt, by: user.bannedByUserId || null, reason: user.banReason || null, until: null };
  if (user.accountStanding !== 'suspended' || (user.standingExpiresAt && Date.parse(user.standingExpiresAt) <= nowMs)) return null;
  // Suspensions set before standingSetAt was stored are dated from the moderation history.
  const set = user.standingSetAt || (user.moderationHistory || []).filter((h) => h.action === 'standing' && h.to === 'suspended').pop()?.createdAt;
  return set ? { kind: 'suspension', word: 'suspension', at: set, by: user.standingSetByUserId || null, reason: user.standingReason || null, until: user.standingExpiresAt || null } : null;
}
// The restriction or warning a suspension replaced, from the moderation history, if it has not
// ended: { standing, expiresAt, reason } or null.
function standingBefore(target) {
  const h = Array.isArray(target.moderationHistory) ? target.moderationHistory : [];
  let i = h.length - 1;
  while (i >= 0 && !(h[i].action === 'standing' && h[i].to === 'suspended')) i--;
  if (i < 0 || !['restricted', 'warning'].includes(h[i].from)) return null;
  let j = i - 1;
  while (j >= 0 && !(h[j].action === 'standing' && h[j].to === h[i].from)) j--;
  const set = j >= 0 ? h[j] : null, expiresAt = set?.expiresAt || null;
  if (expiresAt && Date.parse(expiresAt) <= Date.now()) return null;
  return { standing: h[i].from, expiresAt, reason: set?.reason || null };
}

// Match appeals in Admin → Appeals, newest first, with what this staff member may do (ban appeals:
// lib/banAppeals.js).
function queue(db, staff) {
  const list = [];
  for (const m of db.matches || []) for (const a of matchAppeals(m)) list.push({ kind: 'match', m, a, can: a.status === 'open' ? !matchReviewProblem(db, staff, m, a) : false });
  return list.sort((x, y) => Date.parse(y.a.createdAt) - Date.parse(x.a.createdAt));
}

module.exports = { MATCH_APPEAL_MS, OUTCOMES, outcomeText, staffDecision, matchAppeals, openMatchAppeal, matchAppealProblem, fileMatchAppeal, matchReviewProblem, decideMatchAppeal, applyMatchAppeal, closeMatchAppeal, reviewerExists, blockOf, standingBefore, queue };
