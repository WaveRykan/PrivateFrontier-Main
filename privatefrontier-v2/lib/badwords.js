// Names and words that cannot be used on TokenBlox: slurs, hate, sexual and other very bad
// words. Text is checked after common disguises are undone (leetspeak like n1gg@, separators
// like f.a.g, accents, upper case). Words that are only bad on their own (e.g. "rape",
// "cock", "anal") are checked as whole words, so innocent names such as "grape", "cockpit",
// "analyst" or "bigblackdude" stay allowed.

const LEET = { 0: 'o', 1: 'i', 2: 'z', 3: 'e', 4: 'a', 5: 's', 6: 'g', 7: 't', 8: 'b', 9: 'g', '@': 'a', '$': 's', '!': 'i', '|': 'i', '€': 'e', '£': 'l' };

// Matched anywhere in the squashed text (letters only), so they cannot be hidden inside
// other words or behind separators.
const ANYWHERE = [
  /n+i+g{2,}/, /n+i+g+a+h*s*$/, /^n+i+g+a+/, /n+[i]+g+l+e+t/,
  /f+a+g{2,}/, /f+a+g+o+t/, /f+a+g+e+t/,
  /k+i+k+e+s/, /c+h+i+n+k+s/, /w+e+t+b+a+c+k/, /b+e+a+n+e+r/, /r+a+g+h+e+a+d/, /s+a+n+d+n+i+g/, /t+o+w+e+l+h+e+a+d/,
  /t+r+a+n+n+(y|i+e)/, /r+e+t+a+r+d/, /s+h+e+m+a+l+e/, /d+y+k+e+s/,
  /h+i+t+l+e+r/, /n+a+z+i+s/, /h+e+i+l+h/, /s+i+e+g+h+e+i+l/, /k+k+k/, /g+a+s+t+h+e+j+e+w/, /j+e+w+k+i+l+l/,
  /p+e+d+o+p+h/, /p+e+d+o+f+i+l/, /r+a+p+i+s+t/, /m+o+l+e+s+t/, /i+n+c+e+s+t/, /c+h+i+l+d+p+o+r+n/, /l+o+l+i+c+o+n/,
  /f+u+c+k/, /m+o+t+h+e+r+f/, /s+h+i+t+h+e+a+d/, /b+i+t+c+h/, /w+h+o+r+e/, /s+l+u+t/, /c+u+m+s+l+u+t/,
  /p+u+s+s+y/, /p+e+n+i+s/, /v+a+g+i+n+a/, /d+i+l+d+o/, /b+l+o+w+j+o+b/, /h+a+n+d+j+o+b/, /p+o+r+n/, /h+e+n+t+a+i/, /x+x+x/,
  /k+i+l+l+y+o+u+r+s+e+l+f/, /k+i+l+l+u+r+s+e+l+f/
];
// Bad only as a word of its own.
const WHOLE_WORD = new Set([
  'nig', 'nigs', 'kike', 'chink', 'coon', 'coons', 'spic', 'spics', 'gook', 'gooks', 'wop', 'paki', 'pakis', 'dyke', 'tranny', 'fag', 'fags',
  'nazi', 'rape', 'raped', 'raping', 'rapes', 'pedo', 'pedos', 'cum', 'cock', 'cocks', 'dick', 'dicks', 'cunt', 'cunts', 'twat', 'anal', 'anus',
  'sex', 'sexy', 'nude', 'nudes', 'tits', 'boobs', 'kys', 'isis', 'jihad', 'shit', 'ass', 'asshole', 'bastard', 'nonce'
]);

function undisguise(text) {
  return String(text || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[0-9@$!|€£]/g, (c) => LEET[c] || c);
}
// Innocent words that contain a bad pattern; they are taken out before checking.
const ALLOWED_INSIDE = /sniggers?|sniggering|sniggered|therapists?|penistone/g;
function squash(text) { return undisguise(text).replace(/[^a-z]/g, '').replace(ALLOWED_INSIDE, ''); }
function words(text) { return undisguise(text).split(/[^a-z]+/).filter(Boolean); }
// Also try with every repeated letter written once ("fuuuuck", "niiigga").
function collapse(text) { return text.replace(/([a-z])\1+/g, '$1'); }

function badName(text) {
  const s = squash(text);
  if (!s) return false;
  const c = collapse(s);
  if (ANYWHERE.some((re) => re.test(s) || (re.source.indexOf('{2,}') === -1 && re.test(c)))) return true;
  return words(text).some((w) => WHOLE_WORD.has(w) || WHOLE_WORD.has(collapse(w)));
}

// For chat and support messages: slurs and very bad words become ***, the rest stays.
function maskText(text) {
  const stars = (t) => '*'.repeat(Math.min(8, Math.max(3, t.length)));
  return String(text || '').replace(/[^\s]+/g, (token) => {
    if (!badName(token)) return token;
    // Keep punctuation around the word ("you ***, gg"), mask the rest.
    const m = token.match(/^([.,!?;:"'()]*)(.*?)([.,!?;:"'()]*)$/);
    return m && m[2] ? m[1] + stars(m[2]) + m[3] : stars(token);
  });
}

module.exports = { badName, maskText, squash };
