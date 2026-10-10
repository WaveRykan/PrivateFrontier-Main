'use strict';
// Shop purchase preview in a real browser (Chromium), on the preview dummy data in sandbox money
// mode. Nothing external is contacted. It checks, on desktop and phone:
//   - an item's Buy button opens the preview (card now → with the item, price, Tokens left) and
//     buys nothing by itself;
//   - Confirm without the no-refund tick shows the site's message, and buys nothing;
//   - with the tick, the item is bought once and the shop says so;
//   - Gift (VIP) asks for a username and sends the gift; a sticker shows one preview;
//   - not enough Tokens: the Confirm button is off and Get Tokens is offered;
//   - the pop-up never scrolls sideways.
// Needs playwright-core and a Chromium (PW_CHROMIUM or /opt/pw-browsers).
//   node scripts/perf/shop-preview.js            (SHOTS=<dir> saves screenshots)
const fs = require('fs');
const path = require('path');
const { sandbox, startServer, stopServer, randomPort } = require('./harness');

let chromium;
try { ({ chromium } = require('playwright-core')); } catch { try { ({ chromium } = require(path.join(process.env.PLAYWRIGHT_CORE_DIR || '', 'playwright-core'))); } catch { console.log('playwright-core is not installed: shop preview check skipped'); process.exit(0); } }
const exe = process.env.PW_CHROMIUM || ['/opt/pw-browsers/chromium-1194/chrome-linux/chrome', '/opt/pw-browsers/chromium/chrome-linux/chrome'].find((p) => fs.existsSync(p));
if (!exe) { console.log('No Chromium found: shop preview check skipped'); process.exit(0); }

(async () => {
  const box = sandbox('pf-shopbuy-');
  process.on('exit', box.cleanup);
  const { db, sessions, ids } = require(path.join(__dirname, '..', '..', 'preview', 'seed.js'))(box.dir);
  // The buyer is VIP (so gifting shows); the rival has no Tokens left to spend.
  const vortex = db.users.find((u) => u.id === ids.vortex.id);
  vortex.vipUntil = new Date(Date.now() + 10 * 86400000).toISOString();
  // A new player with no Tokens yet.
  const broke = { id: 'usr_b0b0000000000001', username: 'NoTokens', displayName: 'NoTokens', discordId: '100000000000009201', discordUsername: 'notokens', isAdmin: false, createdAt: new Date().toISOString(), onboarding: { completedAt: new Date().toISOString(), grandfatheredAt: new Date().toISOString() }, connections: { roblox: { connected: true, username: 'NoTokens', id: '9201' } } };
  db.users.push(broke);
  sessions.broke = require(path.join(box.dir, 'lib', 'auth.js')).createSession(db, broke.id, { ip: '127.0.0.1', userAgent: 'shop-preview' });
  fs.writeFileSync(box.dbFile, JSON.stringify(db));
  const port = randomPort();
  const server = await startServer(box.dir, port, { TOKENBLOX_SANDBOX: '1', TESTPAY_WEBHOOK_SECRET: 'shop-preview-secret-0123456789', PF_TEST_NO_COOLDOWNS: '1' });
  const base = 'http://127.0.0.1:' + port;
  const browser = await chromium.launch({ executablePath: exe, args: ['--proxy-server=http://127.0.0.1:9', '--proxy-bypass-list=127.0.0.1;localhost'] });
  const problems = [];
  const read = () => JSON.parse(fs.readFileSync(box.dbFile, 'utf8'));
  const owned = (uid, field) => (read().users.find((u) => u.id === uid)?.[field] || []).slice();
  const shots = process.env.SHOTS;
  try {
    for (const [label, viewport] of [['desktop', { width: 1440, height: 900 }], ['phone', { width: 390, height: 844 }]]) {
      const mobile = viewport.width < 600;
      const ctx = await browser.newContext({ viewport, isMobile: mobile, hasTouch: mobile });
      await ctx.addCookies([{ name: 'pf_session', value: sessions.player, url: base }]);
      const page = await ctx.newPage();
      const errors = [];
      page.on('pageerror', (e) => errors.push(e.message));
      const tab = label === 'desktop' ? 'avatars' : 'borders';
      const field = tab === 'avatars' ? 'ownedAvatars' : 'ownedBorders';
      await page.goto(base + '/shop?tab=' + tab, { waitUntil: 'load' });
      const card = page.locator('.shop-item[data-buy-card]').first();
      const itemId = await card.getAttribute('data-buy-id');
      const before = owned(ids.vortex.id, field);
      await card.locator('form[data-buy-preview] button[type=submit]').click();
      await page.waitForSelector('#buyPop[open]', { timeout: 5000 });
      const view = await page.evaluate(() => {
        const d = document.getElementById('buyPop');
        return { title: d.querySelector('#buyPopTitle').textContent, now: Boolean(d.querySelector('.buy-pop-now .buy-look .avatar')), after: Boolean(d.querySelector('[data-after] .buy-look')), price: d.querySelector('[data-price]').textContent.trim(), left: d.querySelector('[data-left]').textContent.trim(), go: d.querySelector('.buy-pop-go').textContent.trim(), sideways: d.querySelector('.token-pop-body').scrollWidth - d.querySelector('.token-pop-body').clientWidth, fits: d.getBoundingClientRect().height <= innerHeight };
      });
      console.log(`${label}: preview "${view.title}" · price ${view.price} · after ${view.left} · button "${view.go}"`);
      if (!view.now || !view.after) problems.push(`${label}: the preview must show the card now and with the item`);
      if (!/\d/.test(view.price) || !/\d/.test(view.left)) problems.push(`${label}: the price and the Tokens left must be shown`);
      if (view.sideways > 1) problems.push(`${label}: the pop-up scrolls sideways (${view.sideways}px)`);
      if (!view.fits) problems.push(`${label}: the pop-up is taller than the screen`);
      if (owned(ids.vortex.id, field).length !== before.length) problems.push(`${label}: opening the preview bought the item`);
      if (shots) await page.screenshot({ path: path.join(shots, label + '-buy-preview.png') });

      // Confirm without the tick: the site's message, nothing bought.
      await page.locator('#buyPop .buy-pop-go').click();
      await page.waitForTimeout(300);
      const msg = await page.evaluate(() => document.querySelector('#buyPop .pf-field-error:not([hidden])')?.textContent || '');
      if (!/refunded/i.test(msg)) problems.push(`${label}: no site message when the no-refund box is not ticked`);
      if (owned(ids.vortex.id, field).length !== before.length) problems.push(`${label}: bought without the tick`);

      // With the tick: bought once.
      await page.locator('#buyPop input[name=ackNoRefund]').check({ force: true });
      await Promise.all([page.waitForURL(/msg=/, { timeout: 10000 }), page.locator('#buyPop .buy-pop-go').click()]);
      const after = owned(ids.vortex.id, field);
      if (!after.includes(itemId) || after.length !== before.length + 1) problems.push(`${label}: confirming must buy ${itemId} exactly once (had ${before.length}, now ${after.length})`);
      const said = await page.evaluate(() => (document.querySelector('.notice,.flash,[role=status]')?.textContent || '').trim());
      console.log(`${label}: bought ${itemId} → "${said.slice(0, 80)}"`);

      // Gift a friend (VIP): username asked, gift sent to the rival.
      const giftCard = page.locator('.shop-item[data-buy-card]').first();
      const giftId = await giftCard.getAttribute('data-buy-id');
      const rivalBefore = owned(ids.jinx.id, field);
      await giftCard.locator('.gift-pop > summary').click();
      await page.waitForSelector('#buyPop[open]', { timeout: 5000 });
      const giftView = await page.evaluate(() => ({ field: !document.querySelector('#buyPop .buy-pop-gift').hidden, go: document.querySelector('#buyPop .buy-pop-go').textContent.trim(), action: document.querySelector('#buyPop form').getAttribute('action') }));
      if (!giftView.field || !/gift/i.test(giftView.go) || giftView.action !== '/shop/gift') problems.push(`${label}: Gift must open the preview in gift mode (${JSON.stringify(giftView)})`);
      if (shots) await page.screenshot({ path: path.join(shots, label + '-gift-preview.png') });
      await page.locator('#buyPop input[name=ackNoRefund]').check({ force: true });
      await page.locator('#buyPop .buy-pop-go').click();
      await page.waitForTimeout(300);
      const nameMsg = await page.evaluate(() => document.querySelector('#buyPop .pf-field-error:not([hidden])')?.textContent || '');
      if (!/username/i.test(nameMsg)) problems.push(`${label}: no site message when the gift has no username`);
      const rival = read().users.find((u) => u.id === ids.jinx.id);
      await page.locator('#buyPop input[name=username]').fill('@' + rival.username);
      await Promise.all([page.waitForURL(/msg=/, { timeout: 10000 }), page.locator('#buyPop .buy-pop-go').click()]);
      const said2 = await page.evaluate(() => (document.querySelector('.notice,.flash,[role=status]')?.textContent || '').trim());
      console.log(`${label}: gift ${giftId} → "${said2.slice(0, 90)}"`);
      const rivalAfter = owned(ids.jinx.id, field);
      if (!/shared|same internet/i.test(said2) && !(rivalAfter.includes(giftId) && rivalAfter.length === rivalBefore.length + 1)) problems.push(`${label}: the gift did not arrive and the shop did not say why ("${said2}")`);

      // A sticker: one preview, no "now".
      await page.goto(base + '/shop?tab=stickers', { waitUntil: 'load' });
      const st = page.locator('.shop-item[data-buy-card]').first();
      if (await st.count()) {
        await st.locator('form[data-buy-preview] button[type=submit]').click();
        await page.waitForSelector('#buyPop[open]', { timeout: 5000 });
        const single = await page.evaluate(() => ({ single: document.getElementById('buyPop').classList.contains('single'), action: document.querySelector('#buyPop form').getAttribute('action') }));
        if (!single.single || single.action !== '/shop/sticker') problems.push(`${label}: a sticker preview must be a single preview that buys a sticker (${JSON.stringify(single)})`);
        await page.keyboard.press('Escape');
      }
      if (errors.length) problems.push(`${label}: page errors: ${errors.join('; ')}`);
      await ctx.close();
    }

    // Not enough Tokens: Confirm is off and Get Tokens is offered.
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await ctx.addCookies([{ name: 'pf_session', value: sessions.broke, url: base }]);
    const page = await ctx.newPage();
    await page.goto(base + '/shop?tab=backgrounds', { waitUntil: 'load' });
    const cards = page.locator('.shop-item[data-buy-card]');
    let found = false;
    const bal = Number(await page.evaluate(() => document.querySelector('#buyPop form')?.dataset.balance || 0));
    for (let i = 0; i < await cards.count(); i++) {
      if (Number(await cards.nth(i).getAttribute('data-buy-price')) <= bal) continue;
      await cards.nth(i).locator('form[data-buy-preview] button[type=submit]').click();
      await page.waitForSelector('#buyPop[open]', { timeout: 5000 });
      const st = await page.evaluate(() => ({ disabled: document.querySelector('#buyPop .buy-pop-go').disabled, short: !document.querySelector('#buyPop .buy-pop-short').hidden }));
      if (!st.disabled || !st.short) problems.push(`not enough Tokens: Confirm must be off and Get Tokens shown (${JSON.stringify(st)})`);
      found = true; break;
    }
    if (!found) problems.push('not enough Tokens: no item costs more than the balance ' + bal);
    else console.log('not enough Tokens: Confirm is off, Get Tokens shown');
    if (shots) await page.screenshot({ path: path.join(shots, 'desktop-not-enough.png') });
    await ctx.close();
  } finally {
    await browser.close();
    await stopServer(server);
  }
  if (problems.length) { console.error('\nShop preview check found ' + problems.length + ' problem(s):\n- ' + problems.join('\n- ')); process.exit(1); }
  console.log('\nTokenBlox shop preview check passed (preview, tick box, buy once, gift, sticker, not enough Tokens)');
})().catch((err) => { console.error(err); process.exit(1); });
