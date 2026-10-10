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
// Parses the Admin → Platform form. Returns { links } or { error }.
function parse(body) {
  const out = {};
  for (const [k, label] of NETWORKS) {
    const v = clean(body[k]);
    if (v === null) return { error: label + ' must be a full https:// link (or empty).' };
    if (v) out[k] = v;
  }
  return { links: out };
}

module.exports = { NETWORKS, links, parse };
