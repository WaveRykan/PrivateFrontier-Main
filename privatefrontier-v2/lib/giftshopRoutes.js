// Gift card store routes (lib/giftshop.js, pages in lib/giftshophtml.js).
//
// Player:
//   GET  /gift-cards                  the store (?q= search, ?category= one category or "all")
//   GET  /gift-cards/mine             the player's own codes
//   POST /gift-cards/:id/buy          requestKey; pays with unlocked Tokens, hands out the next code
//   POST /gift-cards/mine/:id/reveal  shows the bought code (after one confirmation), recorded
//   GET  /gc-img/gci_<16 hex>.<ext>   a card picture uploaded by staff
// Staff with the gift_store permission (off for Admin and Mod until the owner switches it on):
//   GET  /admin/gift-store            ?edit=<card id>
//   POST /admin/gift-store/cards                      add (multipart, optional picture)
//   POST /admin/gift-store/cards/:id                  edit (multipart)
//   POST /admin/gift-store/cards/:id/(hide|show|delete)
//   POST /admin/gift-store/cards/:id/codes            codes, one per line
//   POST /admin/gift-store/cards/:id/codes/:code/remove
//   POST /admin/gift-store/regions                    region names and their countries
//   POST /admin/gift-store/rules                      where players may buy (all / per product type)
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const gs = require('./giftshop');
const views = require('./giftshophtml');
const location = require('./location');
const { DATA_DIR } = require('./store');

const IMAGE_DIR = path.join(DATA_DIR, 'giftcard-images');
const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };
const CARD = 'gcd_[a-f0-9]{16}';

async function handle(ctx) {
  const { req, res, url, pathname, db, saveDb, send, redirect, parseBody, requireUser, requirePermission, parseMultipart, attachmentContentLooksSafe } = ctx;
  const requireView = ctx.requireView || requirePermission;
  const go = (to, msg, ok = false) => (redirect(res, to + (to.includes('?') ? '&' : '?') + 'msg=' + encodeURIComponent(msg) + (ok ? '&ok=1' : '')), true);
  const msgOf = () => ({ message: url.searchParams.get('msg') || '', ok: url.searchParams.get('ok') === '1' });

  // Card pictures: only our own file names, from data/giftcard-images.
  const img = pathname.match(/^\/gc-img\/(gci_[a-f0-9]{16}\.(png|jpg|webp))$/);
  if (img && (req.method === 'GET' || req.method === 'HEAD')) {
    let data; try { data = fs.readFileSync(path.join(IMAGE_DIR, img[1])); } catch { res.writeHead(404); res.end(); return true; }
    res.writeHead(200, { 'Content-Type': { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' }[img[2]], 'Content-Length': data.length, 'Cache-Control': 'public,max-age=86400', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'none'; sandbox" });
    res.end(req.method === 'HEAD' ? undefined : data); return true;
  }

  if (req.method === 'GET' && pathname === '/gift-cards') {
    const auth = requireUser(req, res, db); if (!auth) return true;
    return send(res, 200, views.storePage(db, auth.user, { q: url.searchParams.get('q') || '', category: url.searchParams.get('category') || '', loc: location.check(auth.user, req), ...msgOf() })), true;
  }
  if (req.method === 'GET' && pathname === '/gift-cards/mine') {
    const auth = requireUser(req, res, db); if (!auth) return true;
    return send(res, 200, views.myCardsPage(db, auth.user, { loc: location.check(auth.user, req), ...msgOf() })), true;
  }
  const buy = pathname.match(new RegExp('^/gift-cards/(' + CARD + ')/buy$'));
  if (req.method === 'POST' && buy) {
    const auth = requireUser(req, res, db); if (!auth) return true;
    const body = await parseBody(req);
    const r = gs.buy(db, auth.user, buy[1], { requestKey: String(body.requestKey || '').slice(0, 80) || null, req });
    if (r.error) return go('/gift-cards', r.error);
    if (!r.duplicate) saveDb(db);
    // A Kinguin card is delivered by the background job (lib/kinguin.js): the order shows Pending.
    if (r.order) return go('/gift-cards/mine', 'Order placed: ' + r.order.name + '. Your code appears here when our supplier delivers it, usually within a few minutes.', true);
    return go('/gift-cards/mine', 'You bought ' + r.delivery.name + '. Reveal the code below when you are ready to use it.', true);
  }
  const reveal = pathname.match(/^\/gift-cards\/mine\/(gcp_[a-f0-9]{16})\/reveal$/);
  if (req.method === 'POST' && reveal) {
    const auth = requireUser(req, res, db); if (!auth) return true;
    await parseBody(req);
    const r = gs.reveal(db, auth.user, reveal[1], { req });
    if (r.error) return go('/gift-cards/mine', r.error);
    if (!r.already) saveDb(db);
    return go('/gift-cards/mine', 'Code revealed.', true);
  }

  // Staff country override (Admin → Players): after checking evidence, with a reason, audited.
  const override = pathname.match(/^\/admin\/users\/(usr_[a-f0-9]+)\/country$/);
  if (req.method === 'POST' && override) {
    const auth = requirePermission(req, res, db, 'country_override'); if (!auth) return true;
    const moderation = require('./moderation');
    const body = await parseBody(req), back = moderation.adminReturn(body);
    const target = db.users.find((u) => u.id === override[1]);
    if (!target) return redirect(res, moderation.withMsg(back, 'Player not found.')), true;
    if (target.id !== auth.user.id && !require('./roles').canActOn(auth.user, target)) return redirect(res, moderation.withMsg(back, 'You can only manage players ranked below you.')), true;
    if (target.id === auth.user.id && !require('./roles').isOwner(auth.user)) return redirect(res, moderation.withMsg(back, 'Ask another staff member to confirm your own country.')), true;
    const r = location.setOverride(db, auth.user, target, body.action === 'remove' ? '' : body.country, body.reason);
    if (!r.error) saveDb(db);
    return redirect(res, moderation.withMsg(back, r.error || (r.removed ? 'Country override removed for @' + target.username + '.' : 'Country confirmed for @' + target.username + '.'))), true;
  }

  if (!pathname.startsWith('/admin/gift-store')) return false;
  // Viewing the admin pages may be a role's "can view" (lib/roles.js VIEWABLE); every change needs gift_store.
  const auth = req.method === 'GET' ? requireView(req, res, db, 'gift_store') : requirePermission(req, res, db, 'gift_store'); if (!auth) return true;
  const admin = '/admin/gift-store';
  if (req.method === 'GET' && pathname === admin) {
    const edit = url.searchParams.get('edit') ? gs.cardById(db, url.searchParams.get('edit')) : null;
    if (edit?.kinguin) return redirect(res, '/admin/gift-store/kinguin?edit=' + edit.id + '#edit'), true;
    return send(res, 200, views.adminPage(db, auth.user, { ...msgOf(), edit, placesFirst: url.searchParams.get('tab') === 'places', detection: { secretSet: Boolean(require('./security').edgeSecret()), country: require('./countries').networkCountry(req) } })), true;
  }
  if (req.method !== 'POST') return false;

  // Add or edit a card. The picture's type is checked from its first bytes, never its name,
  // and it is saved under a new random name.
  const edit = pathname.match(new RegExp('^/admin/gift-store/cards(?:/(' + CARD + '))?$'));
  if (edit) {
    const back = edit[1] ? admin + '?edit=' + edit[1] + '#edit' : admin;
    let parts; try { parts = await parseMultipart(req, MAX_IMAGE_BYTES + 64 * 1024); } catch (e) { return go(back.replace('#edit', ''), /too large/i.test(e.message) ? 'The picture is too big. Use one up to 2 MB.' : 'The form could not be read.'); }
    const body = {}; for (const p of parts) if (!p.filename) body[p.name] = String(p.data || '');
    // The owner lowering a stocked card's price sells its codes for less: a fresh two-step code (security review, October 2026).
    { const cur = edit[1] && gs.cardById(db, edit[1]), next = Math.round(Number(body.priceTokens) * 100);
      if (cur && !cur.kinguin && next < cur.priceCents && require('./roles').isOwner(auth.user)) { const p = require('./v9').freshCodeProblem(db, auth); if (p) return go(admin + '?edit=' + edit[1], p); } }
    const file = parts.find((p) => p.name === 'image' && p.filename && p.data?.length);
    let image = null;
    if (file) {
      if (file.data.length > MAX_IMAGE_BYTES) return go(back.replace('#edit', ''), 'The picture is too big. Use one up to 2 MB.');
      const type = Object.keys(TYPES).find((t) => attachmentContentLooksSafe(t, file.data));
      if (!type) return go(back.replace('#edit', ''), 'Only PNG, JPG or WebP pictures can be used.');
      const checked = gs.cleanCard(db, body); if (checked.error) return go(back.replace('#edit', ''), checked.error);
      image = 'gci_' + crypto.randomBytes(8).toString('hex') + '.' + TYPES[type];
      fs.mkdirSync(IMAGE_DIR, { recursive: true });
      fs.writeFileSync(path.join(IMAGE_DIR, image), file.data, { flag: 'wx' });
    } else if (edit[1] && body.removeImage === '1') image = false;
    const r = edit[1] ? gs.updateCard(db, auth.user, edit[1], body, image) : gs.addCard(db, auth.user, body, image || null);
    if (r.error) return go(back.replace('#edit', ''), r.error);
    saveDb(db);
    return edit[1] ? go(admin + '?edit=' + r.card.id, 'Saved.', true) : go(admin + '?edit=' + r.card.id, r.card.name + ' added. Paste its codes below to put it on sale.', true);
  }
  if (pathname === admin + '/regions' || pathname === admin + '/rules') {
    const body = await parseBody(req);
    let r;
    if (pathname.endsWith('/regions')) {
      const rows = [];
      for (let i = 0; i < 60; i++) if (body['r' + i + '_name'] !== undefined) rows.push({ key: body['r' + i + '_key'], name: body['r' + i + '_name'], countries: body['r' + i + '_countries'], remove: body['r' + i + '_remove'] === '1' });
      r = gs.saveRegions(db, auth.user, rows);
    } else r = gs.saveRules(db, auth.user, body);
    if (r.error) return go(admin + '?tab=places', r.error);
    saveDb(db);
    return go(admin + '?tab=places', pathname.endsWith('/regions') ? 'Regions saved.' : 'Where players can buy is saved.', true);
  }
  const act = pathname.match(new RegExp('^/admin/gift-store/cards/(' + CARD + ')/(hide|show|delete|codes)$'));
  if (act) {
    const [, cardId, what] = act;
    const body = await parseBody(req);
    let r, msg;
    if (what === 'codes') {
      r = gs.addCodes(db, auth.user, cardId, body.codes);
      if (r.error) return go(admin + '?edit=' + cardId, r.error);
      msg = !r.added && r.duplicates && !r.invalid ? 'This gift card has already been submitted.'
        : r.added + ' code' + (r.added === 1 ? '' : 's') + ' added' + (r.duplicates ? '. ' + r.duplicates + ' skipped: this gift card has already been submitted' : '') + (r.invalid ? '. ' + r.invalid + ' skipped: 4 to 200 characters, one per line' : '') + '. In stock: ' + r.inStock + '.';
      saveDb(db);
      return go(admin + '?edit=' + cardId, msg, r.added > 0);
    }
    r = what === 'delete' ? gs.deleteCard(db, auth.user, cardId) : gs.setHidden(db, auth.user, cardId, what === 'hide');
    if (r.error) return go(admin, r.error);
    saveDb(db);
    return go(admin, what === 'delete' ? r.card.name + ' deleted.' : what === 'hide' ? r.card.name + ' is hidden from the store.' : r.card.name + ' is back in the store.', true);
  }
  const rm = pathname.match(new RegExp('^/admin/gift-store/cards/(' + CARD + ')/codes/(gcc_[a-f0-9]{16})/remove$'));
  if (rm) {
    const r = gs.removeCode(db, auth.user, rm[1], rm[2]);
    if (r.error) return go(admin + '?edit=' + rm[1], r.error);
    saveDb(db);
    return go(admin + '?edit=' + rm[1], 'Code removed from stock.', true);
  }
  return false;
}

module.exports = { handle };
