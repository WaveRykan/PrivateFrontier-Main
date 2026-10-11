// Social links shown next to the Login button and the profile controls in the top bar.
// The owner adds them in Admin → Platform; nothing is shown until a real https link is saved.
const NETWORKS = [['discord', 'Discord'], ['x', 'X'], ['youtube', 'YouTube'], ['tiktok', 'TikTok'], ['instagram', 'Instagram']];

function clean(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'https:' || !u.hostname.includes('.') || raw.length > 300 || u.username || u.password) return null;
  return u.toString();
}
// Only the networks with a saved link, in a fixed order.
function links(db) {
  const saved = db?.settings?.socialLinks || {};
  return NETWORKS.filter(([k]) => typeof saved[k] === 'string' && saved[k].startsWith('https://')).map(([k, label]) => ({ key: k, label, url: saved[k] }));
}
// The TokenBlox page on Kinguin, opened by Wallet → Buy → Additional payment options
// (owner decision, October 2026). Only an https link on kinguin.net counts.
function kinguinHost(url) { try { const h = new URL(url).hostname.toLowerCase(); return h === 'kinguin.net' || h.endsWith('.kinguin.net'); } catch { return false; } }
function kinguinUrl(db) {
  const v = db?.settings?.kinguinStoreUrl;
  return typeof v === 'string' && v.startsWith('https://') && kinguinHost(v) ? v : '';
}
// Parses the Admin → Platform form. Returns { links, kinguin } or { error }.
function parse(body) {
  const out = {};
  for (const [k, label] of NETWORKS) {
    const v = clean(body[k]);
    if (v === null) return { error: label + ' must be a full https:// link (or empty).' };
    if (v) out[k] = v;
  }
  const kinguin = clean(body.kinguin);
  if (kinguin === null || (kinguin && !kinguinHost(kinguin))) return { error: 'The Kinguin page must be a full https:// link on kinguin.net (or empty).' };
  return { links: out, kinguin: kinguin || '' };
}

module.exports = { NETWORKS, links, parse, kinguinUrl };
