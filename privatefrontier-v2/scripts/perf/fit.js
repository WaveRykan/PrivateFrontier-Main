'use strict';
// Support must fit one desktop screen (no page scrolling, no panel scrolling). On Wallet, Real
// Money must never scroll inside its panel (owner request, October 2026); the page itself may.
// Opens them in Chromium at common desktop sizes, on the preview dummy data, with and without
// the sandbox banner. Nothing external is used.
//   node scripts/perf/fit.js
const fs = require('fs');
const path = require('path');
const { sandbox, startServer, stopServer, randomPort } = require('./harness');

const { chromium, exe } = require('./browser')('fit check');

const SIZES = [[1920, 1080], [1680, 860], [1536, 864], [1440, 900], [1366, 768], [1280, 720]];
const PAGES = [['/support', '.sp-form .support-form-panel, .sp-side'], ['/wallet', '.wallet-v2 .cash-panel, .wallet-v2 .cash-panel *']];

(async () => {
  const problems = [];
  for (const sandboxMode of ['', '1']) {
    const box = sandbox('pf-fit-');
    const { db, sessions } = require(path.join(__dirname, '..', '..', 'preview', 'seed.js'))(box.dir);
    fs.writeFileSync(box.dbFile, JSON.stringify(db));
    const port = randomPort();
    const server = await startServer(box.dir, port, sandboxMode ? { TOKENBLOX_SANDBOX: '1', TESTPAY_WEBHOOK_SECRET: 'fit-check-secret-0123456789' } : {});
    const base = 'http://127.0.0.1:' + port;
    const browser = await chromium.launch({ executablePath: exe });
    try {
      for (const [w, h] of SIZES) {
        const ctx = await browser.newContext({ viewport: { width: w, height: h } });
        await ctx.addCookies([{ name: 'pf_session', value: sessions.player, url: base }]);
        const page = await ctx.newPage();
        for (const [p, panels] of PAGES) {
          await page.goto(base + p, { waitUntil: 'load' });
          await page.waitForTimeout(200);
          const r = await page.evaluate((sel) => ({ page: Math.max(document.documentElement.scrollHeight, document.body.scrollHeight) - innerHeight, panels: [...document.querySelectorAll(sel)].map((e) => e.scrollHeight - e.clientHeight) }), panels);
          const label = `${p} at ${w}×${h}${sandboxMode ? ' (sandbox banner)' : ''}`;
          if (p === '/support' && r.page > 1) problems.push(`${label}: the page scrolls by ${r.page}px`);
          if (p === '/wallet' && r.panels.some((n) => n > 1)) problems.push(`${label}: Real Money scrolls inside (${r.panels.filter((n) => n > 1).join(', ')}px)`);
          if (p === '/support' && r.panels.some((n) => n > 1)) problems.push(`${label}: a panel scrolls (${r.panels.join(', ')}px)`);
        }
        await ctx.close();
      }
    } finally {
      await browser.close();
      await stopServer(server);
      box.cleanup();
    }
  }
  if (problems.length) { console.error('Fit check found ' + problems.length + ' problem(s):\n- ' + problems.join('\n- ')); process.exit(1); }
  console.log('TokenBlox fit check passed (Support fits one screen and Real Money never scrolls inside, at ' + SIZES.length + ' desktop sizes)');
})().catch((err) => { console.error(err); process.exit(1); });
