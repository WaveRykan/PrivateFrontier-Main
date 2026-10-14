'use strict';
// Site files: Brotli next to gzip, and the stylesheet sent without comments and indentation
// (performance, October 2026).
//
//   Part A (pure Node): lib/cssStrip.js on tricky inputs ("/*" inside strings and url(), escapes,
//   comments between selectors and between tokens) and on public/styles.css itself.
//   Part B (real server in a throw-away folder): br / gzip / plain answers carry the same body
//   (the stripped stylesheet, the script byte for byte), one strong ETag with Vary, 304 for every
//   encoding, cache headers as before, and Brotli is made off the request path (a changed
//   stylesheet is answered with gzip at once, the server stays responsive, br follows).
//   Part C (Chromium): the stylesheet the browser gets builds the same CSSOM as public/styles.css.
//
//   node scripts/perf-static-smoke.js      (CI=true or PF_REQUIRE_BROWSER=1: no browser = failure)
//
// On 2f5cca6 (before this change) checks 1-9 fail (no lib/cssStrip.js), and so do the br, stripped
// body and "made off the request path" checks of Part B.
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('http');
const zlib = require('zlib');
const crypto = require('crypto');
const { sandbox, startServer, stopServer, randomPort, wait } = require('./perf/harness');

const APP = path.join(__dirname, '..');
let checks = 0;
const check = (name, fn) => { checks++; try { fn(); } catch (e) { console.error('check ' + checks + ' (' + name + ') FAILED'); throw e; } };
const { stripCss } = require('../lib/cssStrip');

// ---------- Part A: the stripper ----------
const S = stripCss;
check('comments, indentation and blank lines go', () => assert.equal(S('/* head */\n.a{\n  color:red; /* why */\n\n\n  margin:0\n}\n\n/* end */\n'), '.a{\ncolor:red;\nmargin:0\n}'));
check('"/*" inside strings stays', () => {
  assert.equal(S('.a::before{content:"/* not a comment */"}'), '.a::before{content:"/* not a comment */"}');
  assert.equal(S(".a::before{content:'a/*b'}/*x*/.b{c:d}"), ".a::before{content:'a/*b'}.b{c:d}");
  assert.equal(S('.a{content:"q\\"/*"}/* x */'), '.a{content:"q\\"/*"}');
  assert.equal(S(".a{content:'it\\'s /*'} .b{x:y}"), ".a{content:'it\\'s /*'} .b{x:y}");
});
check('"/*" inside url() stays', () => {
  assert.equal(S('.a{background:url(/img/a/*b.png)}/* c */'), '.a{background:url(/img/a/*b.png)}');
  assert.equal(S('.a{background:URL( data:x/*y*/z )}'), '.a{background:URL( data:x/*y*/z )}');
  assert.equal(S('.a{mask:url("data:image/svg+xml,%3Csvg/*\'*/%3E")}'), '.a{mask:url("data:image/svg+xml,%3Csvg/*\'*/%3E")}');
  assert.equal(S('.a{b:my-url(x/*c*/)}'), '.a{b:my-url(x)}'); // not url(): the comment is a comment
});
check('comments between selectors and tokens', () => {
  assert.equal(S('.a,/* one */\n  .b, .c /* two */ .d{x:y}'), '.a,\n.b, .c  .d{x:y}');
  assert.equal(S('.a/* glued */.b{x:y}'), '.a/**/.b{x:y}'); // .a.b would be another selector
  assert.equal(S('a/**/b{x:1/**/px}'), 'a/**/b{x:1/**/px}');
  assert.equal(S('a{x:y}/**/b{x:y}'), 'a{x:y}b{x:y}');
  assert.equal(S('@media/* m */(max-width:9px){a{b:c}}'), '@media/**/(max-width:9px){a{b:c}}'); // kept: a name before "(" could become a function
  assert.equal(S('@media (max-width:9px){/* m */a{b:c}}'), '@media (max-width:9px){a{b:c}}');
});
check('escapes are copied, an escaped "/" does not start a comment', () => {
  assert.equal(S('.w-1\\/2{x:y}'), '.w-1\\/2{x:y}');
  assert.equal(S('.a\\/*b*/{x:y}'), '.a\\/*b*/{x:y}');
  assert.equal(S('.a{content:"\\2713"} /* c */\n'), '.a{content:"\\2713"}');
  // A hex escape owns one whitespace after it: the space or newline that follows it stays, so a
  // descendant combinator after it is not lost (review, October 2026).
  assert.equal(S('.a\\31 \n .b{x:y}'), '.a\\31 \n.b{x:y}');
  assert.equal(S('.a\\31 .b{x:y}'), '.a\\31 .b{x:y}');
  assert.equal(S('.a\\31\r\n.b{x:y}'), '.a\\31\r\n.b{x:y}');
});
check('a comment between attribute matcher characters is kept', () => {
  assert.equal(S('[a|/**/=b]{x:y}'), '[a|/**/=b]{x:y}');
  assert.equal(S('[a~/* c */=b]{x:y}'), '[a~/**/=b]{x:y}');
  assert.equal(S('[a^/**/=b],[a$/**/=b]{x:y}'), '[a^/**/=b],[a$/**/=b]{x:y}');
});
check('a broken string ends at its newline, an unclosed comment at the end', () => {
  assert.equal(S('.a{content:"open\n  .b{x:y}'), '.a{content:"open\n.b{x:y}');
  assert.equal(S('.a{x:y}\n/* never closed'), '.a{x:y}');
});
const SRC = fs.readFileSync(path.join(APP, 'public', 'styles.css'), 'utf8');
const OUT = S(SRC);
// Outside strings and url(): no comment, no indented line, no blank line.
const bare = OUT.replace(/"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|url\([^)"']*\)/gi, '""');
check('styles.css: comments, indentation and blank lines are gone', () => { assert.ok(!/\/\*/.test(bare), 'a comment is left'); assert.ok(!/^[ \t]/m.test(OUT), 'an indented line is left'); assert.ok(!/\n\n/.test(OUT), 'a blank line is left'); });
check('styles.css: braces still balance, nothing but comments and whitespace removed', () => {
  // A second, regex-based reading (comments, strings and url() matched leftmost first): the two
  // texts hold the same characters once comments and whitespace are taken out.
  const squash = (t) => t.replace(/\/\*[\s\S]*?(?:\*\/|$)|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|url\([^)"']*\)/gi, (m) => m.startsWith('/*') ? '' : m).replace(/\s+/g, '');
  assert.equal(squash(OUT), squash(SRC));
  let depth = 0; for (const ch of bare) { if (ch === '{') depth++; else if (ch === '}') depth--; assert.ok(depth >= 0); } assert.equal(depth, 0);
  assert.ok(OUT.length < SRC.length * 0.95 && /\/\*/.test(fs.readFileSync(path.join(APP, 'public', 'styles.css'), 'utf8')), 'the file on disk keeps its comments');
});
check('stripping is stable and fast', () => { assert.equal(S(OUT), OUT); const t = Date.now(); S(SRC); assert.ok(Date.now() - t < 500, 'took ' + (Date.now() - t) + ' ms'); });

// ---------- Part B: the server ----------
function get(port, p, headers = {}, method = 'GET') {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    http.request({ host: '127.0.0.1', port, path: p, method, headers }, (res) => {
      const parts = []; res.on('data', (c) => parts.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, raw: Buffer.concat(parts), ms: Date.now() - started }));
    }).on('error', reject).end();
  });
}
const decode = (r) => r.headers['content-encoding'] === 'br' ? zlib.brotliDecompressSync(r.raw) : r.headers['content-encoding'] === 'gzip' ? zlib.gunzipSync(r.raw) : r.raw;
const etagOf = (buf) => '"' + crypto.createHash('sha1').update(buf).digest('base64url').slice(0, 20) + '"';
const ALL = { 'accept-encoding': 'gzip, deflate, br, zstd' };

(async () => {
  const box = sandbox('pf-static-');
  process.on('exit', box.cleanup);
  const { db } = require(path.join(APP, 'preview', 'seed.js'))(box.dir);
  fs.writeFileSync(box.dbFile, JSON.stringify(db));
  const port = randomPort();
  const server = await startServer(box.dir, port, { TOKENBLOX_SANDBOX: '1', PF_TEST_NO_COOLDOWNS: '1' });
  try {
    const want = Buffer.from(OUT);
    const appJs = fs.readFileSync(path.join(APP, 'public', 'app.js'));
    // The versions the pages link, made from the files' content (lib/assets.js in the sandbox copy).
    const assets = require(path.join(box.dir, 'lib', 'assets.js'));
    const CSS_V = assets.version('/styles.css'), JS_V = assets.version('/app.js');
    // Warmed at start: br is ready within a few seconds without any request asking for it first.
    let br; for (let i = 0; i < 50; i++) { br = await get(port, '/styles.css?v=' + CSS_V, ALL); if (br.headers['content-encoding'] === 'br') break; await wait(200); }
    check('a browser that accepts br gets the Brotli stylesheet', () => {
      assert.equal(br.status, 200); assert.equal(br.headers['content-encoding'], 'br');
      assert.ok(decode(br).equals(want), 'br body is the stripped stylesheet');
      assert.equal(Number(br.headers['content-length']), br.raw.length);
      assert.equal(br.headers['cache-control'], 'public,max-age=31536000,immutable'); assert.equal(br.headers.vary, 'Accept-Encoding');
    });
    const gz = await get(port, '/styles.css?v=' + CSS_V, { 'accept-encoding': 'gzip, deflate' });
    const plain = await get(port, '/styles.css?v=' + CSS_V);
    check('gzip and plain answers carry the same stripped body', () => {
      assert.equal(gz.headers['content-encoding'], 'gzip'); assert.ok(decode(gz).equals(want));
      assert.equal(plain.headers['content-encoding'], undefined); assert.ok(plain.raw.equals(want));
      assert.ok(br.raw.length < gz.raw.length && gz.raw.length < plain.raw.length, [br.raw.length, gz.raw.length, plain.raw.length].join(' / '));
      assert.equal(plain.headers['content-type'], 'text/css; charset=utf-8'); assert.equal(plain.headers.vary, 'Accept-Encoding');
    });
    check('one strong ETag (of the uncompressed body) for every encoding', () => {
      assert.equal(br.headers.etag, etagOf(want)); assert.equal(gz.headers.etag, br.headers.etag); assert.equal(plain.headers.etag, br.headers.etag);
    });
    const n304 = [];
    for (const h of [ALL, { 'accept-encoding': 'gzip' }, {}]) n304.push(await get(port, '/styles.css?v=' + CSS_V, { ...h, 'if-none-match': br.headers.etag }));
    check('If-None-Match answers 304 for br, gzip and plain, with no body or encoding', () => {
      for (const r of n304) { assert.equal(r.status, 304); assert.equal(r.raw.length, 0); assert.equal(r.headers['content-encoding'], undefined); assert.equal(r.headers.etag, br.headers.etag); assert.equal(r.headers.vary, 'Accept-Encoding'); assert.match(r.headers['cache-control'], /immutable/); }
    });
    const stale = await get(port, '/styles.css?v=' + CSS_V, { ...ALL, 'if-none-match': '"something-else"' });
    check('a different ETag gets the full answer', () => assert.equal(stale.status, 200));
    const head = await get(port, '/styles.css?v=' + CSS_V, ALL, 'HEAD');
    check('HEAD gives the headers and no body', () => { assert.equal(head.status, 200); assert.equal(head.headers['content-encoding'], 'br'); assert.equal(Number(head.headers['content-length']), br.raw.length); assert.equal(head.raw.length, 0); });
    let jsBr; for (let i = 0; i < 25; i++) { jsBr = await get(port, '/app.js?v=' + JS_V, ALL); if (jsBr.headers['content-encoding'] === 'br') break; await wait(200); }
    const jsGz = await get(port, '/app.js?v=' + JS_V, { 'accept-encoding': 'gzip' });
    const jsUnv = await get(port, '/app.js', ALL);
    check('the site script: br and gzip decode to the file byte for byte, same ETag', () => {
      assert.equal(jsBr.headers['content-encoding'], 'br'); assert.ok(decode(jsBr).equals(appJs)); assert.ok(decode(jsGz).equals(appJs));
      assert.equal(jsBr.headers.etag, etagOf(appJs)); assert.equal(jsGz.headers.etag, jsBr.headers.etag);
      assert.equal(jsUnv.headers['cache-control'], 'public,max-age=300'); assert.ok(decode(jsUnv).equals(appJs));
    });
    const font = await get(port, '/fonts/rubik-latin.woff2', ALL);
    const logo = await get(port, '/brand/logo-256.png', ALL);
    const css5 = await get(port, '/styles.css', { 'accept-encoding': 'gzip' });
    check('fonts and images are not compressed again; unversioned files keep the short cache', () => {
      for (const r of [font, logo]) { assert.equal(r.status, 200); assert.equal(r.headers['content-encoding'], undefined); assert.equal(r.headers.vary, undefined); assert.equal(r.headers['cache-control'], 'public,max-age=31536000,immutable'); }
      assert.ok(font.raw.equals(fs.readFileSync(path.join(APP, 'public', 'fonts', 'rubik-latin.woff2'))));
      assert.equal(css5.headers['cache-control'], 'public,max-age=300'); assert.equal(css5.headers['content-encoding'], 'gzip');
    });
    const headPages = await Promise.all(['/', '/robots.txt', '/leaderboard', '/no-such-page'].map((p) => get(port, p, ALL, 'HEAD')));
    const getHome = await get(port, '/', ALL);
    check('[new] HEAD gets the status and headers GET gets, with no body (it was 404 on every page)', () => {
      assert.deepEqual(headPages.map((r) => r.status), [getHome.status, 200, 200, 404]);
      for (const r of headPages) assert.equal(r.raw.length, 0);
      assert.equal(headPages[0].headers['content-type'], getHome.headers['content-type']);
    });
    const wrongCss = await get(port, '/styles.css?v=149', ALL), wrongJs = await get(port, '/app.js?v=47', ALL), rightCss = await get(port, '/styles.css?v=' + CSS_V, ALL);
    check('[new] only the content version is cached for a year; any other ?v= must be checked again (a stale copy can never be pinned)', () => {
      assert.match(CSS_V, /^\d{1,15}$/); assert.match(JS_V, /^\d{1,15}$/);
      assert.equal(rightCss.headers['cache-control'], 'public,max-age=31536000,immutable');
      for (const r of [wrongCss, wrongJs]) { assert.equal(r.status, 200); assert.equal(r.headers['cache-control'], 'no-cache'); assert.ok(r.headers.etag); }
      assert.equal(wrongCss.headers.etag, rightCss.headers.etag, 'same file either way');
    });
    const icons = await Promise.all(['/favicon.ico', '/apple-touch-icon.png', '/apple-touch-icon-precomposed.png'].map((p) => get(port, p, ALL)));
    check('[new] the fixed icon addresses browsers ask for give the logo (they were 404s)', () => {
      for (const r of icons) { assert.equal(r.status, 200); assert.equal(r.headers['content-type'], 'image/png'); assert.equal(r.headers['cache-control'], 'public,max-age=86400'); assert.ok(r.raw.equals(logo.raw)); }
    });
    // A changed stylesheet (a deploy): the next answer is gzip at once, br follows from the thread
    // pool, and the server keeps answering quickly meanwhile (Brotli 11 takes ~1 s for this file).
    const file = path.join(box.dir, 'public', 'styles.css');
    const changed = SRC + '\n/* added */\n.pf-static-test{color:red}\n';
    fs.writeFileSync(file, changed); const later = new Date(Date.now() + 5000); fs.utimesSync(file, later, later);
    const first = await get(port, '/styles.css?v=145', ALL);
    const lag = []; let gotBr = null;
    for (let i = 0; i < 80 && !gotBr; i++) {
      const [h, r] = await Promise.all([get(port, '/healthz'), get(port, '/styles.css?v=145', ALL)]);
      lag.push(h.ms); if (r.headers['content-encoding'] === 'br') gotBr = r; else await wait(50);
    }
    check('Brotli is made off the request path after a change', () => {
      assert.equal(first.headers['content-encoding'], 'gzip', 'the first answer after a change is gzip'); assert.ok(first.ms < 400, 'first answer took ' + first.ms + ' ms');
      assert.ok(decode(first).equals(Buffer.from(S(changed))));
      assert.ok(gotBr && decode(gotBr).equals(Buffer.from(S(changed))), 'br arrives for the new file');
      assert.ok(lag.length >= 2 && Math.max(...lag) < 400, 'the server stayed responsive: ' + lag.join(','));
      assert.equal(gotBr.headers.etag, etagOf(Buffer.from(S(changed)))); assert.notEqual(gotBr.headers.etag, br.headers.etag);
    });

    // ---------- Part C: Chromium builds the same CSSOM ----------
    const { chromium, exe } = require('./perf/browser')('perf static checks');
    const browser = await chromium.launch({ executablePath: exe });
    try {
      fs.writeFileSync(file, SRC); const later2 = new Date(Date.now() + 10000); fs.utimesSync(file, later2, later2);
      for (let i = 0; i < 50; i++) { if ((await get(port, '/styles.css?v=146', ALL)).headers['content-encoding'] === 'br') break; await wait(200); }
      const cssom = async (original) => {
        const ctx = await browser.newContext(); const page = await ctx.newPage(); let enc = null;
        if (original) await page.route(/\/styles\.css/, (route) => route.fulfill({ status: 200, contentType: 'text/css; charset=utf-8', body: SRC }));
        page.on('response', (r) => { if (/styles\.css/.test(r.url())) enc = r.headers()['content-encoding'] || 'none'; });
        await page.goto('http://127.0.0.1:' + port + '/', { waitUntil: 'load' });
        const text = await page.evaluate(() => { const s = document.styleSheets[0]; return /styles\.css/.test(s.href || '') ? [...s.cssRules].map((r) => r.cssText).join('\n') : 'wrong sheet: ' + s.href; });
        await ctx.close(); return { text, enc };
      };
      const served = await cssom(false), orig = await cssom(true);
      check('Chromium gets the stylesheet with br and builds the same CSSOM as public/styles.css', () => {
        assert.equal(served.enc, 'br'); assert.ok(orig.text.length > 300000 && !/^wrong sheet/.test(orig.text), orig.text.slice(0, 80));
        assert.ok(served.text === orig.text, 'CSSOM differs');
      });
    } finally { await browser.close(); }
  } finally { await stopServer(server); }
  console.log('TokenBlox perf static checks passed (' + checks + ' checks)');
})().catch((e) => { console.error(e); process.exit(1); });
