// Match scores. "First to 5" ends when a side reaches 5 round wins. "First to 3+2" means first
// to 3, win by 2: at 3-2 nobody has won yet, play continues until one side leads by 2, with
// no limit (4-2, 5-3, 6-4 ...). The same rules apply to normal and tournament matches.

function parseLabel(value) {
  const text = String(value ?? '').trim();
  const m = text.match(/^(\d{1,2})\s*(?:\+\s*(\d{1,2}))?$/);
  if (!m) return null;
  const firstTo = Number(m[1]), winBy = m[2] ? Number(m[2]) : 0;
  if (firstTo < 1 || firstTo > 25 || winBy > 10) return null;
  return { firstTo, winBy: winBy > 1 ? winBy : 0, label: winBy > 1 ? firstTo + '+' + winBy : String(firstTo) };
}

function formatOf(match) {
  return parseLabel(match?.firstToLabel) || parseLabel(match?.firstTo) || { firstTo: 5, winBy: 0, label: '5' };
}

// Short sentence for the match room and the rules: "First to 3, win by 2".
function describe(match) {
  const f = formatOf(match);
  return f.winBy ? 'First to ' + f.firstTo + ', win by ' + f.winBy : 'First to ' + f.firstTo;
}

// What happens at the close finish, for the match room explanation.
function closeFinish(match) {
  const f = formatOf(match);
  if (!f.winBy) return '';
  const tie = f.firstTo + '-' + (f.firstTo - f.winBy + 1);
  return 'At ' + tie + ' nobody has won yet: keep playing until one side leads by ' + f.winBy + ' (for example ' + (f.firstTo + 1) + '-' + (f.firstTo + 1 - f.winBy) + ' or ' + (f.firstTo + 2) + '-' + (f.firstTo + 2 - f.winBy) + ').';
}

// A final score is valid when the match would have ended exactly there: the winner reached
// the target with the required lead, and the match did not already end one round earlier.
function checkScore(match, winnerRounds, loserRounds) {
  const f = formatOf(match);
  const a = Number(winnerRounds), b = Number(loserRounds);
  if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0 || b < 0 || a > 99 || b > 99) return 'Type the final score as two whole numbers.';
  const lead = Math.max(1, f.winBy);
  if (a <= b) return 'The winning side must have more round wins than the losing side.';
  if (a < f.firstTo) return 'The winner needs ' + f.firstTo + ' round wins. ' + a + '-' + b + ' is not a finished match.';
  if (a === f.firstTo) {
    if (a - b < lead) return describe(match) + ': at ' + a + '-' + b + ' the match is not over yet. Keep playing until one side leads by ' + lead + '.';
    return '';
  }
  // Past the target only happens in a win-by match, and it ends the moment the lead reaches the margin.
  if (!f.winBy) return 'First to ' + f.firstTo + ' ends at ' + f.firstTo + ' round wins, so ' + a + '-' + b + ' is not possible.';
  if (a - b !== lead) return describe(match) + ' ends as soon as one side leads by ' + lead + ', so ' + a + '-' + b + ' is not possible.';
  return '';
}

module.exports = { parseLabel, formatOf, describe, closeFinish, checkScore };
