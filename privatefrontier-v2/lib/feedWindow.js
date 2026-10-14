'use strict';
// The match room shows match events and chat as one timeline, but they are two lists. Taking the
// newest N of each separately left a gap when one list is much busier than the other (the early
// "Match created / joined / ready" events next to chat message 100, with 100 messages missing
// between them, then "Load earlier" put those messages above the events). Both lists are cut at
// the same moment instead: a window holds every event and every message from the cutoff time on,
// so the page, the live poll and "Load earlier" always show an unbroken stretch of the match
// (performance, October 2026).
const crypto = require('crypto');

const at = (x) => Date.parse(x && x.createdAt) || 0;

// The window that ends at endEv / endCh (exclusive) and holds at most `limit` items of each list.
// Returns where it starts in each list.
function feedWindow(events, chat, { endEv = events.length, endCh = chat.length, limit = 500 } = {}) {
  endEv = Math.max(0, Math.min(endEv, events.length));
  endCh = Math.max(0, Math.min(endCh, chat.length));
  let evFrom = Math.max(0, endEv - limit), chFrom = Math.max(0, endCh - limit);
  // A list that had to be cut sets the cutoff; the later of the two cuts wins, so nothing older
  // than it is shown from the other list either (it comes with "Load earlier").
  let cutoff = -Infinity;
  if (evFrom > 0) cutoff = Math.max(cutoff, at(events[evFrom]));
  if (chFrom > 0) cutoff = Math.max(cutoff, at(chat[chFrom]));
  if (cutoff > -Infinity) {
    while (evFrom < endEv && at(events[evFrom]) < cutoff) evFrom++;
    while (chFrom < endCh && at(chat[chFrom]) < cutoff) chFrom++;
  }
  return { evFrom, chFrom };
}

// Changes when names may be shown differently: the hidden players (the match starting reveals
// them), file access, and the players' current usernames. The page and /live use the same key, so
// a feed rendered before the match started is redrawn with real names after it.
// It also changes with every server start: the /live cursors are positions in the lists, and after
// a restart (a crash can undo the newest lines, then new lines take their positions) an open room
// must redraw once instead of keeping a line that is gone and missing the one that replaced it.
const BOOT_ID = crypto.randomBytes(6).toString('hex');
function viewKey(match, hiddenIds, fileViewer, usernameOf) {
  const players = [...new Set([...(match.creatorPlayerIds || []), ...(match.joinerPlayerIds || []), match.creatorId, match.joinerId, ...(match.formerJoinerIds || [])])].filter(Boolean).sort();
  return crypto.createHash('sha1').update(JSON.stringify([BOOT_ID, [...hiddenIds].sort(), Boolean(fileViewer), players.map((uid) => usernameOf(uid) || '')])).digest('hex').slice(0, 12);
}

module.exports = { feedWindow, viewKey };
