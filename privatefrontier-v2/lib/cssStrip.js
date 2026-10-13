'use strict';
// The stylesheet is sent without its comments, leading indentation and blank lines; this is done
// in memory when server.js reads public/styles.css, and the file itself stays as written
// (performance, October 2026). It follows the CSS tokenizer, so the browser gets exactly the same
// rules: quoted strings, unquoted url(...) and escapes are copied unchanged (a "/*" inside them is
// not a comment), a run of spaces, tabs, newlines and comments that held a newline becomes one
// newline, a run without a newline keeps its spaces and loses its comments, and a comment that
// stood alone between two characters that could join into one token is kept as "/**/".
const NAME = /[\w\-\u0080-\uffff]/;
const JOINS = /[\w\-+.#@%\\!<>/*(|~^$=\u0080-\uffff]/;
const isWs = (c) => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f';

function stripCss(src) {
  const s = String(src), n = s.length;
  // `last` is the last character written (reading it back from `out` would copy the string each time).
  let out = '', last = '', i = 0, from = 0;
  const put = (t) => { out += t; last = t[t.length - 1]; };
  const flush = (to) => { if (to > from) put(s.slice(from, to)); };
  while (i < n) {
    const c = s[i];
    if (c === '"' || c === "'") {
      // A string ends at its own quote; an escaped character (an escaped newline too) is part of it.
      // An unescaped newline ends a broken string just before it, as in the browser.
      let j = i + 1;
      while (j < n && s[j] !== c && s[j] !== '\n' && s[j] !== '\r' && s[j] !== '\f') j += s[j] === '\\' ? (s[j + 1] === '\r' && s[j + 2] === '\n' ? 3 : 2) : 1;
      i = j < n && s[j] === c ? j + 1 : Math.min(j, n);
      continue;
    }
    if (c === '\\') {
      // A hex escape takes up to 6 hex digits and then one whitespace character (\r\n counts as one),
      // which belongs to the escape: it is copied as it is, never merged into a following run.
      if (/[0-9a-fA-F]/.test(s[i + 1] || '')) { let j = i + 1; while (j < n && j < i + 7 && /[0-9a-fA-F]/.test(s[j])) j++; if (s[j] === '\r' && s[j + 1] === '\n') j += 2; else if (isWs(s[j])) j++; i = j; continue; }
      i += i + 1 < n && !isWs(s[i + 1]) ? 2 : 1; continue;
    }
    if ((c === 'u' || c === 'U') && /^url\(/i.test(s.slice(i, i + 4)) && !(i > 0 && (NAME.test(s[i - 1]) || s[i - 1] === '\\'))) {
      // url( without a quote is one token up to ")": nothing inside it is a comment.
      let j = i + 4;
      while (j < n && isWs(s[j])) j++;
      if (s[j] !== '"' && s[j] !== "'") { while (j < n && s[j] !== ')') j += s[j] === '\\' ? 2 : 1; i = Math.min(j + 1, n); continue; }
      i += 4; continue;
    }
    if (!isWs(c) && !(c === '/' && s[i + 1] === '*')) { i++; continue; }
    // A run of whitespace and comments.
    flush(i);
    let j = i, ws = '', nl = false;
    for (;;) {
      if (j < n && isWs(s[j])) { if (s[j] === ' ' || s[j] === '\t') ws += s[j]; else nl = true; j++; }
      else if (s[j] === '/' && s[j + 1] === '*') { const e = s.indexOf('*/', j + 2); j = e < 0 ? n : e + 2; }
      else break;
    }
    if (nl) { if (last && j < n && last !== '\n') put('\n'); }
    else if (ws) { if (last && j < n) put(ws); }
    else if (last && j < n && JOINS.test(last) && JOINS.test(s[j])) put('/**/');
    i = from = j;
  }
  flush(n);
  return out;
}

module.exports = { stripCss };
