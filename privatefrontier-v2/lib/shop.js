// Shop (profile items), VIP membership and Tips. Items cost Tokens (0.5–5), go straight into
// the player's profile locker, and every purchase or tip is a ledger entry.
const { id, now, money, userBalance, appendLedger, audit, notify } = require('./store');

const RARITIES = {
  common: { name: 'Common', order: 1 },
  uncommon: { name: 'Uncommon', order: 2 },
  rare: { name: 'Rare', order: 3 },
  epic: { name: 'Epic', order: 4 },
  legendary: { name: 'Legendary', order: 5 },
  mythical: { name: 'Mythical', order: 6 }
};

const VIP_PRICE_CENTS = 300;
const VIP_DAYS = 30;
const TIP_MIN_CENTS = 50;
const TIP_DAILY_LIMIT_CENTS = 5000;
const TIP_MIN_ACCOUNT_AGE_DAYS = 7;
const FEATURED_COUNT = 3;
const FEATURED_DISCOUNT_PERCENT = 20;

const ITEMS = [
  // Titles
  { id: 'rookie', type: 'title', name: 'Rookie', rarity: 'common', priceCents: 50 },
  { id: 'grinder', type: 'title', name: 'Grinder', rarity: 'common', priceCents: 75 },
  { id: 'sharpshooter', type: 'title', name: 'Sharpshooter', rarity: 'uncommon', priceCents: 100 },
  { id: 'frontliner', type: 'title', name: 'Frontliner', rarity: 'uncommon', priceCents: 125 },
  { id: 'tactician', type: 'title', name: 'Tactician', rarity: 'rare', priceCents: 200 },
  { id: 'clutch_king', type: 'title', name: 'Clutch King', rarity: 'rare', priceCents: 250 },
  { id: 'unbreakable', type: 'title', name: 'Unbreakable', rarity: 'epic', priceCents: 300 },
  { id: 'warlord', type: 'title', name: 'Warlord', rarity: 'epic', priceCents: 350 },
  { id: 'legend', type: 'title', name: 'Living Legend', rarity: 'legendary', priceCents: 450 },
  { id: 'blox_royalty', type: 'title', name: 'Blox Royalty', rarity: 'legendary', priceCents: 500 },
  // Borders
  { id: 'steel', type: 'border', name: 'Steel', rarity: 'common', priceCents: 50 },
  { id: 'mint', type: 'border', name: 'Mint', rarity: 'common', priceCents: 75 },
  { id: 'ocean', type: 'border', name: 'Ocean', rarity: 'uncommon', priceCents: 100 },
  { id: 'ember', type: 'border', name: 'Ember', rarity: 'uncommon', priceCents: 125 },
  { id: 'amethyst', type: 'border', name: 'Amethyst', rarity: 'rare', priceCents: 200 },
  { id: 'neon_pulse', type: 'border', name: 'Neon Pulse', rarity: 'rare', priceCents: 250 },
  { id: 'inferno', type: 'border', name: 'Inferno', rarity: 'epic', priceCents: 300 },
  { id: 'aurora', type: 'border', name: 'Aurora', rarity: 'epic', priceCents: 350 },
  { id: 'galaxy', type: 'border', name: 'Galaxy', rarity: 'legendary', priceCents: 450 },
  { id: 'royal_gold', type: 'border', name: 'Royal Gold', rarity: 'legendary', priceCents: 500 },
  // Blocky avatars (original artwork in a classic blocky-game style)
  { id: 'blox_classic', type: 'avatar', name: 'Classic Blox', rarity: 'common', priceCents: 50 },
  { id: 'blox_bacon', type: 'avatar', name: 'Bacon Hair', rarity: 'common', priceCents: 75 },
  { id: 'blox_builder', type: 'avatar', name: 'Builder', rarity: 'uncommon', priceCents: 100 },
  { id: 'blox_zombie', type: 'avatar', name: 'Zombie', rarity: 'uncommon', priceCents: 125 },
  { id: 'blox_pirate', type: 'avatar', name: 'Pirate', rarity: 'rare', priceCents: 200 },
  { id: 'blox_ninja', type: 'avatar', name: 'Ninja', rarity: 'rare', priceCents: 250 },
  { id: 'blox_knight', type: 'avatar', name: 'Knight', rarity: 'epic', priceCents: 300 },
  { id: 'blox_astro', type: 'avatar', name: 'Astronaut', rarity: 'epic', priceCents: 350 },
  { id: 'blox_robot', type: 'avatar', name: 'Robot', rarity: 'legendary', priceCents: 450 },
  { id: 'blox_king', type: 'avatar', name: 'Blox King', rarity: 'legendary', priceCents: 500 },
  // Mythical (animated): avatars, titles, borders and backgrounds with moving effects.
  { id: 'myth_storm_titan', type: 'avatar', name: 'Storm Titan', rarity: 'mythical', priceCents: 750 },
  { id: 'myth_phoenix', type: 'avatar', name: 'Phoenix Lord', rarity: 'mythical', priceCents: 800 },
  { id: 'myth_void_walker', type: 'avatar', name: 'Void Walker', rarity: 'mythical', priceCents: 850 },
  { id: 'myth_frost_monarch', type: 'avatar', name: 'Frost Monarch', rarity: 'mythical', priceCents: 900 },
  { id: 'myth_celestial', type: 'avatar', name: 'Celestial Seraph', rarity: 'mythical', priceCents: 1000 },
  { id: 'storm_bringer', type: 'title', name: 'Storm Bringer', rarity: 'mythical', priceCents: 600 },
  { id: 'hellfire', type: 'title', name: 'Hellfire', rarity: 'mythical', priceCents: 700 },
  { id: 'void_sovereign', type: 'title', name: 'Void Sovereign', rarity: 'mythical', priceCents: 800 },
  { id: 'eternal_frost', type: 'title', name: 'Eternal Frost', rarity: 'mythical', priceCents: 900 },
  { id: 'celestial', type: 'title', name: 'Celestial', rarity: 'mythical', priceCents: 1000 },
  { id: 'myth_storm', type: 'border', name: 'Storm Ring', rarity: 'mythical', priceCents: 750 },
  { id: 'myth_hellfire', type: 'border', name: 'Hellfire Ring', rarity: 'mythical', priceCents: 800 },
  { id: 'myth_void', type: 'border', name: 'Void Rift', rarity: 'mythical', priceCents: 850 },
  { id: 'myth_frost', type: 'border', name: 'Frostbite', rarity: 'mythical', priceCents: 900 },
  { id: 'myth_celestial', type: 'border', name: 'Celestial Halo', rarity: 'mythical', priceCents: 1000 },
  // Profile backgrounds (shown behind the player card and the profile header). Nobody gets one
  // for free; the owner can add more with an uploaded picture (Admin → Platform → Shop).
  { id: 'bg_midnight', type: 'background', name: 'Midnight Grid', rarity: 'common', priceCents: 100 },
  { id: 'bg_ocean', type: 'background', name: 'Deep Ocean', rarity: 'common', priceCents: 200 },
  { id: 'bg_forest', type: 'background', name: 'Emerald Forest', rarity: 'uncommon', priceCents: 300 },
  { id: 'bg_sunset', type: 'background', name: 'Sunset Blox', rarity: 'uncommon', priceCents: 400 },
  { id: 'bg_lava', type: 'background', name: 'Lava Flow', rarity: 'rare', priceCents: 500 },
  { id: 'bg_ice', type: 'background', name: 'Frozen Peak', rarity: 'rare', priceCents: 600 },
  { id: 'bg_neon', type: 'background', name: 'Neon City', rarity: 'epic', priceCents: 700 },
  { id: 'bg_galaxy', type: 'background', name: 'Galaxy Swirl', rarity: 'epic', priceCents: 800 },
  { id: 'bg_aurora', type: 'background', name: 'Northern Lights', rarity: 'legendary', priceCents: 900 },
  { id: 'bg_royal', type: 'background', name: 'Royal Gold', rarity: 'legendary', priceCents: 1000 },
  { id: 'bg_thunderstorm', type: 'background', name: 'Thunderstorm', rarity: 'mythical', priceCents: 1200 },
  { id: 'bg_hellscape', type: 'background', name: 'Hellscape', rarity: 'mythical', priceCents: 1300 },
  { id: 'bg_void_nebula', type: 'background', name: 'Void Nebula', rarity: 'mythical', priceCents: 1400 },
  { id: 'bg_blizzard', type: 'background', name: 'Blizzard', rarity: 'mythical', priceCents: 1500 },
  { id: 'bg_celestial', type: 'background', name: 'Celestial Heaven', rarity: 'mythical', priceCents: 1500 }
];
// Built-in background art: pure CSS (no outside images).
const BACKGROUND_CSS = {
  bg_midnight: 'linear-gradient(rgba(0,229,255,.08) 1px,transparent 1px) 0 0/22px 22px,linear-gradient(90deg,rgba(0,229,255,.08) 1px,transparent 1px) 0 0/22px 22px,linear-gradient(160deg,#0b1020,#05070d)',
  bg_ocean: 'radial-gradient(120% 90% at 20% 0%,#1b6fb8 0,transparent 60%),radial-gradient(90% 80% at 100% 100%,#0b3d6b 0,transparent 60%),linear-gradient(180deg,#06213d,#020b16)',
  bg_forest: 'radial-gradient(80% 70% at 15% 20%,#2f9b5f 0,transparent 60%),radial-gradient(70% 70% at 90% 80%,#14532d 0,transparent 65%),linear-gradient(160deg,#0b2a1a,#04110a)',
  bg_sunset: 'linear-gradient(180deg,#ff8a3d 0,#ff4f7b 45%,#5b2a86 80%,#1e1238 100%)',
  bg_lava: 'radial-gradient(60% 60% at 30% 100%,#ff6a00 0,transparent 70%),radial-gradient(50% 50% at 80% 90%,#ff2d00 0,transparent 70%),linear-gradient(180deg,#1a0500,#3d0b00)',
  bg_ice: 'radial-gradient(80% 60% at 70% 0%,#e7fbff 0,transparent 55%),linear-gradient(160deg,#9fe3ff 0,#3a8cc7 55%,#0e2a45 100%)',
  bg_neon: 'linear-gradient(90deg,rgba(255,0,170,.18) 1px,transparent 1px) 0 0/28px 28px,radial-gradient(70% 90% at 10% 100%,#ff00aa 0,transparent 55%),radial-gradient(70% 90% at 90% 0%,#00e5ff 0,transparent 55%),linear-gradient(160deg,#14002a,#05000d)',
  bg_galaxy: 'radial-gradient(1px 1px at 20% 30%,#fff 50%,transparent 51%) 0 0/60px 60px,radial-gradient(1px 1px at 70% 60%,#cdd6ff 50%,transparent 51%) 0 0/80px 80px,radial-gradient(70% 70% at 60% 40%,#6a3cff 0,transparent 60%),radial-gradient(60% 60% at 20% 80%,#ff4fd8 0,transparent 60%),linear-gradient(160deg,#0b0620,#020107)',
  bg_aurora: 'radial-gradient(80% 50% at 30% 10%,rgba(46,230,166,.85) 0,transparent 60%),radial-gradient(70% 50% at 80% 20%,rgba(123,97,255,.8) 0,transparent 60%),linear-gradient(180deg,#071a2a,#020810)',
  bg_royal: 'radial-gradient(70% 80% at 50% 0%,rgba(255,224,138,.55) 0,transparent 60%),repeating-linear-gradient(45deg,rgba(255,211,77,.08) 0 10px,transparent 10px 20px),linear-gradient(160deg,#3a2400,#120b00)',
  // Mythical: the base picture; the moving effects (rain, lightning, embers, stars, snow, rays)
  // are layers drawn by the stylesheet (.bg-fx-<id>).
  bg_thunderstorm: 'radial-gradient(90% 60% at 30% 0%,#3a4a6b 0,transparent 60%),radial-gradient(80% 60% at 85% 10%,#2a3550 0,transparent 60%),linear-gradient(180deg,#141b2c,#05070d)',
  bg_hellscape: 'radial-gradient(90% 70% at 50% 110%,#ff4d00 0,transparent 60%),radial-gradient(60% 50% at 10% 100%,#b31200 0,transparent 70%),linear-gradient(180deg,#1a0200,#420800)',
  bg_void_nebula: 'radial-gradient(60% 60% at 30% 40%,rgba(143,60,255,.75) 0,transparent 60%),radial-gradient(50% 50% at 75% 60%,rgba(255,60,200,.55) 0,transparent 60%),linear-gradient(160deg,#0b0420,#010006)',
  bg_blizzard: 'radial-gradient(80% 60% at 50% 0%,rgba(220,245,255,.55) 0,transparent 60%),linear-gradient(180deg,#5b9cc8 0,#1e4a6e 60%,#0a1d2e 100%)',
  bg_celestial: 'radial-gradient(70% 70% at 50% 0%,rgba(255,236,170,.9) 0,transparent 55%),radial-gradient(60% 60% at 50% 100%,rgba(140,120,255,.45) 0,transparent 60%),linear-gradient(180deg,#3b2f6b,#120c2a)'
};
// Legendary and Mythical cosmetics move. Legendary: one gentle effect; Mythical: several.
function fxClass(type, itemId) {
  const r = rarityOf(type, itemId);
  return r === 'mythical' ? 'fx-mythical' : r === 'legendary' ? 'fx-legendary' : '';
}
// Classes for a background layer (the moving layers for built-in Legendary/Mythical ones).
function backgroundFx(itemId) {
  const item = findItem('background', itemId);
  if (!item || item.custom || !['legendary', 'mythical'].includes(item.rarity)) return '';
  return 'bg-fx bg-fx-' + item.id + ' ' + fxClass('background', item.id);
}
// A title as shown everywhere: its rarity colour, and its effect for Legendary and Mythical.
function titleHtml(titleId, label) {
  const item = findItem('title', titleId);
  const text = String(label || item?.name || titleId || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#039;' }[c]));
  const cls = item ? 'rarity-' + item.rarity + ' title-fx-' + item.id + ' ' + fxClass('title', item.id) : BASE_TITLE_KIND[titleId] === 'achievement' ? 'rarity-achievement' : 'rarity-starter';
  return '<span class="pf-title ' + cls.trim() + '" data-text="' + text + '">' + text + '</span>';
}
// What a locker item is, for the label under it: a shop rarity, or Starter / Achievement for
// the free and earned ones.
const BASE_TITLE_KIND = { newbie: 'starter', competitor: 'achievement', challenger: 'achievement', veteran: 'achievement', champion: 'achievement', elite: 'achievement', recruiter: 'achievement' };
function rarityLabel(type, itemId) {
  const item = findItem(type, itemId);
  if (item) return { key: item.rarity, name: RARITIES[item.rarity].name };
  if (type === 'avatar' && STARTER_AVATARS.some((x) => x.id === itemId)) return { key: 'starter', name: 'Starter' };
  if (type === 'title' && BASE_TITLE_KIND[itemId] === 'starter') return { key: 'starter', name: 'Starter' };
  if (itemId === 'none') return { key: 'none', name: 'Nothing equipped' };
  // Referral prizes (lib/referrals.js) are earned like achievements and sorted with them.
  if (itemId === 'recruiter') return { key: 'achievement', name: 'Referral' };
  return { key: 'achievement', name: 'Achievement' };
}
// Locker order in Customize: from the lowest rarity to the highest (nothing equipped first,
// then Starter, Common ... Mythical, then items earned with achievements), cheaper first
// within a rarity, then by name.
const LOCKER_ORDER = { none: 0, starter: 1, common: 2, uncommon: 3, rare: 4, epic: 5, legendary: 6, mythical: 7, achievement: 8 };
function sortLocker(type, ids) {
  const key = (itemId) => { const item = findItem(type, itemId); return [LOCKER_ORDER[rarityLabel(type, itemId).key] ?? 9, item ? item.priceCents || 0 : 0, String(item?.name || itemId).toLowerCase()]; };
  return ids.slice().sort((a, b) => { const x = key(a), y = key(b); return x[0] - y[0] || x[1] - y[1] || (x[2] < y[2] ? -1 : x[2] > y[2] ? 1 : 0); });
}
// Uploaded backgrounds (owner) live in settings.shop.customBackgrounds and are added to the
// catalog here, so buying, gifting and equipping work exactly like the built-in ones.
const CUSTOM_BG_FILE = /^bgc_[a-f0-9]{16}\.(png|jpg|webp)$/;
function registerCustomBackgrounds(db) {
  if (db) lastDb = db;
  for (let i = ITEMS.length - 1; i >= 0; i--) if (ITEMS[i].custom) { ITEM_BY_ID.delete(ITEMS[i].type + ':' + ITEMS[i].id); ITEMS.splice(i, 1); }
  for (const b of db?.settings?.shop?.customBackgrounds || []) {
    if (!b || !/^bgc_[a-f0-9]{16}$/.test(String(b.id)) || !CUSTOM_BG_FILE.test(String(b.file)) || b.removedAt) continue;
    const item = { id: b.id, type: 'background', name: String(b.name || 'Background').slice(0, 40), rarity: RARITIES[b.rarity] ? b.rarity : 'rare', priceCents: Math.max(50, Math.round(Number(b.priceCents) || 100)), custom: true, file: b.file, hidden: b.enabled === false };
    ITEMS.push(item); ITEM_BY_ID.set('background:' + item.id, item);
  }
}
// CSS for a background id (or '' for none). Uploaded files are served from /bg/<file>.
function backgroundCss(itemId) {
  if (BACKGROUND_CSS[itemId]) return BACKGROUND_CSS[itemId];
  const item = ITEM_BY_ID.get('background:' + itemId);
  return item && item.custom && CUSTOM_BG_FILE.test(item.file) ? "url('/bg/" + item.file + "') center/cover no-repeat,#0b0b10" : '';
}
const ITEM_BY_ID = new Map(ITEMS.map((x) => [x.type + ':' + x.id, x]));
const LOCKER_FIELD = { avatar: 'ownedAvatars', title: 'ownedTitles', border: 'ownedBorders', background: 'ownedBackgrounds' };

function findItem(type, itemId) { return ITEM_BY_ID.get(type + ':' + itemId) || null; }
function rarityOf(type, itemId) { return findItem(type, itemId)?.rarity || null; }

// ---------- Avatar artwork (64x64 SVG, drawn here so nothing is copied) ----------
const RARITY_BG = { common: ['#3a4250', '#1d222b'], uncommon: ['#1f6b52', '#0f2f25'], rare: ['#1d5fa8', '#0c2442'], epic: ['#6b34b8', '#2a1248'], legendary: ['#c98a00', '#4a2f00'], mythical: ['#a3123a', '#1c0010'] };
// Mythical avatars bring their own backdrop colours.
const AVATAR_BG = { recruiter: ['#2a1f6b', '#0a0820'], myth_storm_titan: ['#18306b', '#030817'], myth_phoenix: ['#7a1600', '#170300'], myth_void_walker: ['#3b0f6b', '#06010f'], myth_frost_monarch: ['#1d6a99', '#03111e'], myth_celestial: ['#4a3a8f', '#120a2c'] };
function face(eyes = '#1b1b1f', mouth = 'smile') {
  const m = mouth === 'flat' ? '<path d="M27 35h10" stroke="#1b1b1f" stroke-width="2.4" stroke-linecap="round"/>'
    : mouth === 'none' ? '' : '<path d="M27 33.5q5 4.5 10 0" stroke="#1b1b1f" stroke-width="2.4" fill="none" stroke-linecap="round"/>';
  return `<rect x="25.5" y="24" width="3.4" height="5.4" rx="1.7" fill="${eyes}"/><rect x="35.1" y="24" width="3.4" height="5.4" rx="1.7" fill="${eyes}"/>${m}`;
}
const head = (skin) => `<rect x="18" y="13" width="28" height="28" rx="6.5" fill="${skin}"/>`;
const torso = (shirt, extra = '') => `<rect x="12" y="45" width="40" height="24" rx="6" fill="${shirt}"/>${extra}`;
const AVATAR_ART = {
  // Referral prize (20 friends): a blocky player with a cyan headset and a gold star on the shirt.
  recruiter: () => torso('#5b3fd6', '<path d="M32 49l2.4 4.9 5.4.8-3.9 3.8.9 5.4-4.8-2.5-4.8 2.5.9-5.4-3.9-3.8 5.4-.8z" fill="#ffd34d"/>') + head('#f0c29a') + face() + '<path d="M16 26c0-10 7-15 16-15s16 5 16 15" stroke="#00e5ff" stroke-width="3" fill="none"/><rect x="13" y="24" width="6" height="10" rx="3" fill="#00e5ff"/><rect x="45" y="24" width="6" height="10" rx="3" fill="#00e5ff"/>',
  blox_classic: () => torso('#2b7bd8') + head('#f5cd3b') + face(),
  blox_bacon: () => torso('#3a9b4f') + head('#f0c29a') + face() + '<path d="M16.5 22c0-7 6-11 15.5-11S47.5 15 47.5 22c-2 1.6-4 .4-5-1-1.6 2-4 2-5.5.3-1.6 1.9-4 1.9-5.5.2-1.6 1.7-4 1.7-5.4 0-1.4 1.6-3.6 1.6-5-.2-1 1.2-3 1.8-4.6.7z" fill="#7a4523"/>',
  blox_builder: () => torso('#f08a1c', '<rect x="23" y="45" width="5" height="24" fill="#ffe14d" opacity=".9"/><rect x="36" y="45" width="5" height="24" fill="#ffe14d" opacity=".9"/>') + head('#e2b386') + face() + '<path d="M18.5 21c0-8.5 6-12.5 13.5-12.5S45.5 12.5 45.5 21z" fill="#ffc21a"/><rect x="14" y="19.5" width="36" height="4" rx="2" fill="#e8a400"/><rect x="30.5" y="9" width="3" height="11" fill="#e8a400"/>',
  blox_zombie: () => torso('#5d4632', '<path d="M12 60l6-4 5 5 6-5 6 5 5-4 6 4 6-4v13H12z" fill="#3e2e20"/>') + head('#86b84a') + face('#2a0d0d', 'flat') + '<rect x="21" y="16" width="6" height="3" rx="1" fill="#5f8a2f"/><rect x="38" y="31" width="5" height="3" rx="1" fill="#5f8a2f"/>',
  blox_pirate: () => torso('#c62d35', '<rect x="12" y="51" width="40" height="4" fill="#f4f4f4"/><rect x="12" y="59" width="40" height="4" fill="#f4f4f4"/>') + head('#f0c29a') + face() + '<rect x="24" y="23.5" width="7" height="6.5" rx="2" fill="#151515"/><path d="M18 24l28-6" stroke="#151515" stroke-width="1.6"/><path d="M10 19c7-11 37-11 44 0-8 4-36 4-44 0z" fill="#1d1d1d"/><circle cx="32" cy="13.5" r="2.6" fill="#f2f2f2"/>',
  blox_ninja: () => torso('#25313a', '<rect x="12" y="53" width="40" height="4" fill="#c62d35"/>') + head('#25313a') + '<rect x="18" y="22" width="28" height="9.5" fill="#f0c29a"/>' + face('#1b1b1f', 'none') + '<rect x="16" y="17" width="32" height="3.5" rx="1.5" fill="#c62d35"/><path d="M47 18l7 3-7 1z" fill="#c62d35"/>',
  blox_knight: () => torso('#8f9ea8', '<path d="M32 45v24" stroke="#6d7c86" stroke-width="3"/>') + '<rect x="17" y="12" width="30" height="30" rx="7" fill="#b9c6ce"/><rect x="21" y="23.5" width="22" height="5" rx="2" fill="#1e252b"/><path d="M32 12v30" stroke="#93a2ab" stroke-width="2"/><path d="M28 12c0-6 3-9 9-9-1 4-2 6-5 9z" fill="#d32f3a"/>',
  blox_astro: () => torso('#e9eef2', '<rect x="36" y="51" width="9" height="6" rx="1.5" fill="#2b7bd8"/>') + '<circle cx="32" cy="28" r="18" fill="#f4f7f9"/><rect x="20" y="19" width="24" height="18" rx="8" fill="#1a3b66"/><path d="M24 23c3-2 7-2 9-1" stroke="#9fd3ff" stroke-width="2.4" stroke-linecap="round" fill="none"/>',
  blox_robot: () => torso('#55697a', '<circle cx="32" cy="55" r="4" fill="#00e5ff"/>') + '<rect x="18" y="14" width="28" height="27" rx="5" fill="#8396a6"/><rect x="23" y="22" width="7" height="5" rx="1.5" fill="#00e5ff"/><rect x="34" y="22" width="7" height="5" rx="1.5" fill="#00e5ff"/><path d="M25 34h14M25 34v2M29 34v2M33 34v2M37 34v2" stroke="#2c3a46" stroke-width="2"/><path d="M32 14V7" stroke="#8396a6" stroke-width="2.4"/><circle class="fx-pulse" cx="32" cy="6" r="2.8" fill="#ff5a5f"/>',
  // Free starter avatars (common): every new player gets one of these at random.
  starter_cap: () => torso('#d64545') + head('#f0c29a') + face() + '<path d="M17.5 21c0-8 6.5-12 14.5-12s14.5 4 14.5 12z" fill="#d64545"/><rect x="30" y="18.5" width="22" height="3.6" rx="1.8" fill="#a83232"/>',
  starter_headset: () => torso('#2bb3a3') + head('#e2b386') + face() + '<path d="M16.5 27c0-11 7-16 15.5-16s15.5 5 15.5 16" stroke="#1f2a33" stroke-width="3" fill="none"/><rect x="13" y="24" width="6" height="10" rx="2.5" fill="#1f2a33"/><rect x="45" y="24" width="6" height="10" rx="2.5" fill="#1f2a33"/><path d="M15.5 33q2 6 9 6" stroke="#1f2a33" stroke-width="2" fill="none"/>',
  starter_beanie: () => torso('#7b5cd6') + head('#f5cd3b') + face() + '<path d="M17.5 22c0-8.5 6.5-13 14.5-13s14.5 4.5 14.5 13z" fill="#7b5cd6"/><rect x="17" y="19" width="30" height="4.5" rx="2" fill="#5a3fb0"/><circle cx="32" cy="8.5" r="3.2" fill="#c9b8ff"/>',
  starter_glasses: () => torso('#f08a1c') + head('#c98f63') + face('#1b1b1f', 'smile') + '<rect x="22.5" y="22" width="9" height="8" rx="2.5" fill="none" stroke="#1b1b1f" stroke-width="2"/><rect x="32.5" y="22" width="9" height="8" rx="2.5" fill="none" stroke="#1b1b1f" stroke-width="2"/><path d="M31.5 25h1" stroke="#1b1b1f" stroke-width="2"/><path d="M18 16c3-4 8-5 14-5s11 1 14 5" stroke="#3b2414" stroke-width="5" fill="none"/>',
  starter_bandana: () => torso('#3a9b4f') + head('#f0c29a') + face() + '<rect x="17.5" y="15" width="29" height="6" rx="2" fill="#2f6fd6"/><circle cx="23" cy="18" r="1" fill="#fff"/><circle cx="30" cy="18" r="1" fill="#fff"/><circle cx="37" cy="18" r="1" fill="#fff"/><path d="M46 17l7-3-2 7z" fill="#2f6fd6"/>',
  blox_king: () => torso('#6c2bb0', '<path d="M12 50h40" stroke="#ffcf3d" stroke-width="3"/><path d="M32 45v24" stroke="#ffcf3d" stroke-width="2.4"/>') + head('#f5cd3b') + face() + '<path d="M17.5 17l4-9 5.5 6 5-8 5 8 5.5-6 4 9z" fill="#ffcf3d" stroke="#d99a00" stroke-width="1"/><circle class="fx-twinkle" cx="32" cy="12" r="1.8" fill="#e53935"/><circle cx="23.5" cy="14" r="1.4" fill="#29b6f6"/><circle cx="40.5" cy="14" r="1.4" fill="#29b6f6"/><path class="fx-twinkle fx-d2" d="M50 8l1 2.4 2.4 1-2.4 1-1 2.4-1-2.4-2.4-1 2.4-1z" fill="#fff6c2"/>',
  // Mythical: every moving part has an fx-* class (animated in styles.css).
  myth_storm_titan: () => '<path class="fx-bolt" d="M9 3 4 17h5l-3 11 9-15h-5l3-10z" fill="#8ff0ff"/><path class="fx-bolt fx-d2" d="M53 5l-5 11h4l-3 9 8-12h-4l3-8z" fill="#c9f6ff"/>' + torso('#1d3a78', '<path class="fx-pulse" d="M34 47l-5 9h4l-2 9 7-11h-4l2-7z" fill="#5ee9ff"/>') + head('#cfe0f5') + '<rect class="fx-pulse" x="24.5" y="23" width="5.4" height="5" rx="1.6" fill="#38e1ff"/><rect class="fx-pulse" x="34.1" y="23" width="5.4" height="5" rx="1.6" fill="#38e1ff"/><path d="M27 34h10" stroke="#1b2a44" stroke-width="2.4" stroke-linecap="round"/><path d="M18 18l3-8 4 5 3-7 4 6 4-6 3 7 4-5 3 8z" fill="#9fb4d4"/><circle class="fx-twinkle" cx="14" cy="34" r="1.2" fill="#bff7ff"/><circle class="fx-twinkle fx-d3" cx="51" cy="30" r="1.2" fill="#bff7ff"/>',
  myth_phoenix: () => '<path class="fx-flame" d="M10 50c-4-12 2-20 5-30 3 8 6 10 6 17 2-8 6-12 9-21 4 9 7 13 9 21 1-7 4-10 7-17 3 10 9 18 5 30z" fill="#ff5a00"/><path class="fx-flame fx-d2" d="M16 50c-2-9 2-14 4-21 2 6 4 8 4 12 2-6 5-9 8-15 3 6 6 9 8 15 0-4 2-6 4-12 2 7 6 12 4 21z" fill="#ffc21a"/>' + torso('#b3170c', '<path d="M32 46l-6 10 6 12 6-12z" fill="#ff9f1a"/>') + head('#ffb347') + '<rect class="fx-pulse" x="25.5" y="24" width="3.4" height="5.4" rx="1.7" fill="#fff36b"/><rect class="fx-pulse" x="35.1" y="24" width="3.4" height="5.4" rx="1.7" fill="#fff36b"/><path d="M27 33.5q5 4.5 10 0" stroke="#5a1200" stroke-width="2.4" fill="none" stroke-linecap="round"/><circle class="fx-ember" cx="12" cy="58" r="1.4" fill="#ffd27a"/><circle class="fx-ember fx-d2" cx="50" cy="60" r="1.2" fill="#ffb347"/><circle class="fx-ember fx-d3" cx="30" cy="62" r="1.1" fill="#fff0a8"/><circle class="fx-ember fx-d4" cx="42" cy="58" r="1" fill="#ff8a3d"/>',
  myth_void_walker: () => '<g class="fx-orbit"><circle cx="32" cy="5" r="2.2" fill="#e2b8ff"/><circle cx="59" cy="32" r="1.6" fill="#9b6bff"/><circle cx="32" cy="59" r="1.9" fill="#ff7ae0"/><circle cx="5" cy="32" r="1.4" fill="#c9a2ff"/></g>' + torso('#120a24', '<path class="fx-pulse" d="M26 52h12M29 57h6M32 47v18" stroke="#b46bff" stroke-width="1.6"/>') + '<path d="M14 42c0-20 8-31 18-31s18 11 18 31z" fill="#1d0f38"/><rect x="21" y="18" width="22" height="20" rx="8" fill="#05010c"/><rect class="fx-pulse" x="25" y="25" width="4.6" height="3.4" rx="1.6" fill="#d17bff"/><rect class="fx-pulse" x="34.4" y="25" width="4.6" height="3.4" rx="1.6" fill="#d17bff"/>',
  myth_frost_monarch: () => torso('#2f7fc1', '<path d="M24 48l8 8 8-8M32 56v12" stroke="#d8f4ff" stroke-width="1.8" fill="none"/>') + head('#e3f6ff') + face('#1a6fb3') + '<path class="fx-shimmer" d="M17 17l3-11 4 7 3-10 5 9 5-9 3 10 4-7 3 11z" fill="#bdefff" stroke="#7fd6ff" stroke-width="1"/><circle class="fx-twinkle" cx="32" cy="9" r="1.6" fill="#ffffff"/><circle class="fx-snow" cx="9" cy="2" r="1.3" fill="#fff"/><circle class="fx-snow fx-d2" cx="52" cy="2" r="1.1" fill="#fff"/><circle class="fx-snow fx-d3" cx="22" cy="2" r=".9" fill="#e6f8ff"/><circle class="fx-snow fx-d4" cx="44" cy="2" r="1.2" fill="#fff"/>',
  myth_celestial: () => '<path class="fx-wing" d="M18 50C6 46 2 34 4 24c5 8 10 11 16 13z" fill="#f3efff"/><path class="fx-wing fx-wing-r" d="M46 50c12-4 16-16 14-26-5 8-10 11-16 13z" fill="#f3efff"/>' + torso('#f7f2ff', '<path d="M32 45v24M24 50h16" stroke="#e8b923" stroke-width="2.4"/>') + head('#ffe2a6') + face('#5a3f00') + '<ellipse class="fx-halo" cx="32" cy="8" rx="11" ry="3.2" fill="none" stroke="#ffd34d" stroke-width="2.4"/><path class="fx-twinkle" d="M9 12l1 2.5 2.5 1-2.5 1-1 2.5-1-2.5-2.5-1 2.5-1z" fill="#fff6c2"/><path class="fx-twinkle fx-d3" d="M55 16l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z" fill="#fff6c2"/>'
};
// The plain colour avatars from the first version (Default, Cyan/Scarlet/Violet Core). Removed
// from every locker; whoever wore one wears their starter avatar instead.
const LEGACY_AVATARS = ['default', 'cyan', 'scarlet', 'violet'];
const STARTER_AVATARS = [
  { id: 'starter_cap', name: 'Cap Kid' }, { id: 'starter_headset', name: 'Headset Gamer' }, { id: 'starter_beanie', name: 'Beanie' },
  { id: 'starter_glasses', name: 'Glasses' }, { id: 'starter_bandana', name: 'Bandana' }
];
function randomStarterAvatar() { return STARTER_AVATARS[require('crypto').randomInt(STARTER_AVATARS.length)].id; }

// Every avatar, title, border and sticker that exists, with a readable name. Used for the
// owner's locker, staff gifting and checks on what may be equipped.
const BASE_COSMETICS = {
  avatar: [['gold', 'Gold'], ['emerald', 'Emerald'], ['recruiter', 'Recruiter']],
  title: [['newbie', 'Newbie'], ['challenger', 'Challenger'], ['veteran', 'Veteran'], ['champion', 'Champion'], ['elite', 'Elite'], ['recruiter', 'Recruiter']],
  border: [['cyan', 'Cyan'], ['scarlet', 'Scarlet'], ['gold', 'Gold'], ['diamond', 'Diamond'], ['recruiter', 'Recruiter']]
};
function allCosmetics() {
  const out = { avatar: [...BASE_COSMETICS.avatar, ...STARTER_AVATARS.map((x) => [x.id, x.name + ' (starter)'])], title: [...BASE_COSMETICS.title], border: [...BASE_COSMETICS.border], background: [], sticker: [] };
  for (const item of ITEMS) out[item.type].push([item.id, item.name + ' (' + RARITIES[item.rarity].name + ')']);
  for (const st of require('./stickers').STICKERS) out.sticker.push([st.id, st.name]);
  return out;
}

function avatarArt(itemId) {
  const draw = AVATAR_ART[itemId];
  if (!draw) return '';
  const [a, b] = AVATAR_BG[itemId] || RARITY_BG[rarityOf('avatar', itemId) || 'common'];
  const gid = 'g' + itemId.replace(/[^a-z]/g, '');
  const fx = fxClass('avatar', itemId);
  return `<svg class="blox-art${fx ? ' ' + fx : ''}" viewBox="0 0 64 64" aria-hidden="true" focusable="false"><defs><linearGradient id="${gid}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient></defs><rect width="64" height="64" fill="url(#${gid})"/>${draw()}</svg>`;
}

// ---------- Shop rotation (Admin → Shop rotation) ----------
// The shop changes at one moment for everyone: the reset time in the owner's time zone
// (default 00:00 Israel time), every N days. The countdown players see is the same instant
// converted to their own clock. Every tab (avatars, titles, borders, backgrounds, stickers)
// shows exactly SHOP_SLOTS items (5 per row, 2 rows): the items staff marked "always" first,
// then a random pick of the "rotation" items. "Off" items are never on sale. Each item can
// also get its own price. Featured items are picked at random from what is on sale, unless
// staff pinned them.
const ROTATION_TYPES = ['avatar', 'title', 'border', 'background', 'sticker'];
const SHOP_SLOTS = 10;
const ROTATION_DEFAULTS = { timezone: 'Asia/Jerusalem', resetTime: '00:00', everyDays: 1, featuredCount: FEATURED_COUNT, featuredDiscountPercent: FEATURED_DISCOUNT_PERCENT, items: {}, featured: [], shuffle: 0 };
// Everything of one type that can be sold (stickers live in lib/stickers.js).
function catalog(type) {
  if (type === 'sticker') return require('./stickers').STICKERS.map((x) => ({ id: x.id, type: 'sticker', name: x.name, rarity: x.rarity, priceCents: x.priceCents }));
  return ITEMS.filter((x) => x.type === type);
}
let lastDb = null; // the live database (set on load), for callers that do not pass one
function validTimeZone(tz) { if (typeof tz !== 'string' || !tz || tz.length > 64) return false; try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; } }
function rotationSettings(db = lastDb) {
  const saved = db?.settings?.shop?.rotation || {};
  const int = (v, min, max, d) => { const n = Number(v); return Number.isInteger(n) && n >= min && n <= max ? n : d; };
  const items = {};
  for (const [key, v] of Object.entries(saved.items || {})) {
    if (!v || typeof v !== 'object') continue;
    const status = ['always', 'rotation', 'off'].includes(v.status) ? v.status : 'rotation';
    const priceCents = Number.isInteger(v.priceCents) && v.priceCents >= 10 && v.priceCents <= 100000 ? v.priceCents : null;
    items[key] = { status, priceCents };
  }
  return {
    timezone: validTimeZone(saved.timezone) ? saved.timezone : ROTATION_DEFAULTS.timezone,
    resetTime: /^([01]\d|2[0-3]):[0-5]\d$/.test(String(saved.resetTime)) ? saved.resetTime : ROTATION_DEFAULTS.resetTime,
    everyDays: int(saved.everyDays, 1, 30, 1),
    featuredCount: int(saved.featuredCount, 0, 8, ROTATION_DEFAULTS.featuredCount),
    featuredDiscountPercent: int(saved.featuredDiscountPercent, 0, 90, ROTATION_DEFAULTS.featuredDiscountPercent),
    items,
    featured: (Array.isArray(saved.featured) ? saved.featured : []).filter((k) => typeof k === 'string' && ITEM_BY_ID.has(k)).slice(0, 8),
    shuffle: int(saved.shuffle, 0, 1e9, 0)
  };
}
// Milliseconds the time zone is ahead of UTC at that instant.
const TZ_FORMATS = new Map();
function tzOffsetMs(tz, ms) {
  if (!TZ_FORMATS.has(tz)) TZ_FORMATS.set(tz, new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }));
  const parts = Object.fromEntries(TZ_FORMATS.get(tz).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour % 24, +parts.minute, +parts.second) - Math.floor(ms / 1000) * 1000;
}
// The UTC instant of a wall-clock time in a time zone (daylight saving included): the first
// instant the local clock shows that time or later. A time that happens twice (clocks go back)
// is its first occurrence; a time that does not exist (clocks go forward) is the first instant
// after the gap, so every window starts and ends at the same moment.
function zonedToUtc(tz, y, mo, d, h, mi) {
  const wall = Date.UTC(y, mo, d, h, mi);
  const localAt = (t) => t + tzOffsetMs(tz, t);
  const tries = [...new Set([wall - 2 * 86400000, wall, wall + 2 * 86400000].map((x) => wall - tzOffsetMs(tz, x)))];
  const exact = tries.filter((t) => localAt(t) === wall);
  if (exact.length) return Math.min(...exact);
  // In the gap: the local clock is before the time at `lo` and past it at `hi`.
  let lo = Math.min(...tries), hi = Math.max(...tries);
  if (localAt(hi) < wall || localAt(lo) >= wall) return wall - tzOffsetMs(tz, wall);
  while (hi - lo > 1000) {
    const mid = lo + Math.floor((hi - lo) / 2000) * 1000;
    if (localAt(mid) >= wall) hi = mid; else lo = mid;
  }
  return hi;
}
function rotationWindow(nowMs = Date.now(), db = lastDb) {
  const r = rotationSettings(db);
  const [h, mi] = r.resetTime.split(':').map(Number);
  const local = new Date(nowMs + tzOffsetMs(r.timezone, nowMs));
  let day = Math.floor(Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate()) / 86400000);
  const seen = new Map();
  const at = (n) => { if (!seen.has(n)) { const d = new Date(n * 86400000); seen.set(n, zonedToUtc(r.timezone, d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), h, mi)); } return seen.get(n); };
  // Compared as instants, so a reset moved by daylight saving still has "now" inside its window.
  if (at(day) > nowMs) day -= 1;
  else if (at(day + 1) <= nowMs) day += 1;
  const startDay = day - (((day % r.everyDays) + r.everyDays) % r.everyDays);
  return { startMs: at(startDay), endMs: at(startDay + r.everyDays), period: startDay, settings: r };
}
// Calendar day (UTC) for the daily tip limit; the shop's own day is rotationWindow().
function dayKey(nowMs = Date.now()) { return new Date(nowMs).toISOString().slice(0, 10); }
function nextResetIso(nowMs = Date.now(), db = lastDb) { return new Date(rotationWindow(nowMs, db).endMs).toISOString(); }
function itemKey(item) { return item.type + ':' + item.id; }
function itemStatus(r, item) { return r.items[itemKey(item)]?.status || 'rotation'; }
function seeded(seedText) {
  let seed = 2166136261;
  for (const ch of seedText) seed = Math.imul(seed ^ ch.charCodeAt(0), 16777619) >>> 0;
  return () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
}
function shuffled(list, rand) { const out = list.slice(); for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [out[i], out[j]] = [out[j], out[i]]; } return out; }
// What is on sale in the current rotation, the same for everyone.
let lineupCache = null;
function lineup(nowMs = Date.now(), db = lastDb) {
  const sig = JSON.stringify(db?.settings?.shop?.rotation || {}) + '|' + ITEMS.map((x) => x.id + (x.hidden ? '-' : '')).join(',') + '|' + require('./stickers').STICKERS.length;
  if (lineupCache && lineupCache.sig === sig && nowMs >= lineupCache.value.startMs && nowMs < lineupCache.value.endMs) return lineupCache.value;
  const value = buildLineup(nowMs, db);
  lineupCache = { sig, value };
  return value;
}
function buildLineup(nowMs, db) {
  const w = rotationWindow(nowMs, db), r = w.settings;
  const seedBase = w.period + ':' + r.shuffle;
  const onSale = new Set();
  const byType = {};
  for (const type of ROTATION_TYPES) {
    const pool = catalog(type).filter((x) => !x.hidden && itemStatus(r, x) !== 'off');
    const always = pool.filter((x) => itemStatus(r, x) === 'always').slice(0, SHOP_SLOTS);
    const picked = always.concat(shuffled(pool.filter((x) => itemStatus(r, x) === 'rotation'), seeded(seedBase + ':' + type)).slice(0, SHOP_SLOTS - always.length));
    picked.forEach((x) => onSale.add(itemKey(x)));
    byType[type] = picked.sort((a, b) => RARITIES[a.rarity].order - RARITIES[b.rarity].order || a.priceCents - b.priceCents);
  }
  let featured = r.featured.map((k) => ITEM_BY_ID.get(k)).filter((x) => x && onSale.has(itemKey(x)));
  if (!featured.length && r.featuredCount) {
    // One of each type in turn (avatar, title, border, background), at random from what is on sale.
    const rand = seeded(seedBase + ':featured');
    const byType = ['avatar', 'title', 'border', 'background'].map((t) => shuffled(ITEMS.filter((x) => x.type === t && onSale.has(itemKey(x))), rand));
    for (let round = 0; featured.length < r.featuredCount && round < 40; round++) {
      const list = byType[round % byType.length];
      if (list.length) featured.push(list.shift());
      if (byType.every((l) => !l.length)) break;
    }
  }
  return { ...w, onSale, byType, featured: featured.slice(0, Math.max(r.featuredCount, r.featured.length ? featured.length : 0)) };
}
function onSale(item, nowMs = Date.now(), db = lastDb) { return Boolean(item && !item.hidden && lineup(nowMs, db).onSale.has(itemKey(item))); }
function featuredItems(nowMs = Date.now(), db = lastDb) { return lineup(nowMs, db).featured; }
function basePrice(item, db = lastDb) { return rotationSettings(db).items[itemKey(item)]?.priceCents || item.priceCents; }
function priceFor(item, nowMs = Date.now(), db = lastDb) {
  const full = basePrice(item, db), l = lineup(nowMs, db);
  const featured = l.featured.some((x) => x.type === item.type && x.id === item.id);
  const pct = l.settings.featuredDiscountPercent;
  if (!featured || !pct) return { priceCents: full, featured: false };
  return { priceCents: Math.max(TIP_MIN_CENTS / 2, Math.round((full * (100 - pct)) / 100 / 5) * 5), featured: true, fullCents: full, percent: pct };
}

// ---------- VIP ----------
function isVip(user, nowMs = Date.now()) { return Boolean(user && Date.parse(user.vipUntil || 0) > nowMs); }

function owns(user, item) { return (user[LOCKER_FIELD[item.type]] || []).includes(item.id); }

// Every purchase goes through economy.sell: one order with a request key (a double click or a
// retry is charged once), delivery in the same step (a failed delivery charges nothing), and
// the backed part becomes TokenBlox revenue once delivered (VIP: day by day as it is provided).
// opts: { payWith: 'tokens' | 'cash', requestKey }.
function sale(db, user, args, opts = {}) {
  return require('./economy').sell(db, user, { ...args, payWith: opts.payWith === 'cash' ? 'cash' : opts.payWith === 'bonus' ? 'bonus' : 'tokens', requestKey: opts.requestKey || null });
}
// The price the player confirmed in the buy pop-up (posted with the form). When the item costs
// something else by the time the request arrives (the daily reset ended a discount, or staff
// changed the price), nothing is charged and the player sees the new price. Callers that post
// no confirmed price (renewals, tests) are not checked. A retry of a request that was already
// charged and delivered (same one-time request key) is not a new purchase: economy.sell answers
// it as the duplicate it is.
function priceChanged(confirmed, priceCents, name, { db = null, userId = null, requestKey = null } = {}) {
  if (confirmed === undefined || confirmed === null || String(confirmed).trim() === '') return null;
  if (Number(confirmed) === priceCents) return null;
  if (db && userId && requestKey && require('./economy').sales(db).some((o) => o.userId === userId && o.requestKey === String(requestKey) && o.status === 'delivered')) return null;
  return { error: 'The price of ' + name + ' changed to ' + money(priceCents) + '. Nothing was charged. Check the new price and buy again.', code: 'price_changed', priceCents };
}
function giveItem(user, item) {
  const field = LOCKER_FIELD[item.type];
  user[field] = Array.isArray(user[field]) ? user[field] : [];
  if (!user[field].includes(item.id)) user[field].push(item.id);
}
function buyItem(db, user, type, itemId, nowMs = Date.now(), opts = {}) {
  const item = findItem(type, itemId);
  if (!item || item.hidden) return { error: 'That item is not in the shop.' };
  if (owns(user, item)) return { error: 'You already own ' + item.name + '.' };
  if (!onSale(item, nowMs, db)) return { error: item.name + ' is not in the shop right now. It may come back in a later rotation.' };
  const { priceCents } = priceFor(item, nowMs, db);
  const changed = priceChanged(opts.confirmedPriceCents, priceCents, item.name, { db, userId: user.id, requestKey: opts.requestKey });
  if (changed) return changed;
  const r = sale(db, user, { sku: 'item:' + item.type + ':' + item.id, name: item.name, priceCents, category: 'shop', type: 'shop_purchase', note: 'Shop: ' + item.name + ' (' + RARITIES[item.rarity].name + ' ' + item.type + ')', deliver: () => giveItem(user, item) }, opts);
  if (r.error) return r;
  if (r.duplicate) return { ok: true, item, priceCents, duplicate: true };
  audit(db, { actorUserId: user.id, action: 'shop_item_bought', targetType: 'user', targetId: user.id, after: { type, itemId, priceCents, orderId: r.order.id } });
  notify(db, user.id, 'shop', 'New ' + item.type + ': ' + item.name, 'It is in your profile now. Equip it with Customize Profile.', '/profile');
  return { ok: true, item, priceCents, order: r.order };
}

function extendVip(user, days, nowMs = Date.now()) {
  const startMs = Math.max(nowMs, Date.parse(user.vipUntil || 0) || 0);
  user.vipUntil = new Date(startMs + days * 86400000).toISOString();
  user.vipReminderFor = null;
}
function buyVip(db, user, nowMs = Date.now(), opts = {}) {
  const { vipCents, vipDays } = shopSettings(db);
  const changed = priceChanged(opts.confirmedPriceCents, vipCents, 'VIP', { db, userId: user.id, requestKey: opts.requestKey });
  if (changed) return changed;
  // VIP bought on top of VIP that has not ended pays for the days after it, so it is earned then.
  const startsMs = Math.max(nowMs, Date.parse(user.vipUntil || 0) || 0);
  const r = sale(db, user, { sku: 'vip', name: 'VIP for ' + vipDays + ' days', priceCents: vipCents, category: 'vip', deferDays: vipDays, earnFromMs: startsMs, type: 'vip_purchase', note: 'VIP for ' + vipDays + ' days', deliver: () => extendVip(user, vipDays, nowMs) }, opts);
  if (r.error) return r;
  if (opts.autoRenew !== undefined) user.vipSubscription = { ...(user.vipSubscription || {}), autoRenew: Boolean(opts.autoRenew), payWith: opts.payWith === 'cash' ? 'cash' : 'tokens', startedAt: user.vipSubscription?.startedAt || now(), failures: 0 };
  // Automatic renewal renews exactly the VIP period that was bought (see renewVips).
  if (user.vipSubscription?.autoRenew) user.vipSubscription.renewFrom = user.vipUntil;
  audit(db, { actorUserId: user.id, action: 'vip_bought', targetType: 'user', targetId: user.id, after: { vipUntil: user.vipUntil, orderId: r.order?.id || null, autoRenew: Boolean(user.vipSubscription?.autoRenew) } });
  notify(db, user.id, 'shop', 'You are VIP', 'VIP is active until ' + new Date(user.vipUntil).toUTCString().slice(5, 22) + ' UTC. ' + (user.vipSubscription?.autoRenew ? 'It renews automatically; cancel any time in the Shop.' : 'It does not renew by itself.'), '/shop?tab=vip');
  return { ok: true, vipUntil: user.vipUntil, order: r.order };
}
// VIP subscription: renews from the wallet when VIP ends, if the player turned renewal on.
// A failed payment retries once a day for 3 days, then renewal stops. Cancelling only stops
// future renewals; the period already paid for stays. Renewal can only be turned on while VIP
// is active, and it renews that period (sub.renewFrom): turning it on never buys VIP by itself.
const VIP_RENEW_GRACE_MS = 7 * 86400000;
function setVipAutoRenew(db, user, on, nowMs = Date.now()) {
  if (on && !isVip(user, nowMs)) return { error: 'Automatic renewal is for an active VIP. Get VIP first, then turn renewal on.' };
  // Turned on again, the next tick may try at once (an earlier attempt today does not count).
  user.vipSubscription = { ...(user.vipSubscription || {}), autoRenew: Boolean(on), failures: 0, ...(on ? { renewFrom: user.vipUntil, lastAttemptAt: null } : { cancelledAt: now() }) };
  audit(db, { actorUserId: user.id, action: on ? 'vip_autorenew_on' : 'vip_autorenew_off', targetType: 'user', targetId: user.id });
  return { ok: true };
}
// Turns automatic renewal off (refund, staff removal): nothing more is charged.
function stopVipRenewal(user, reason, nowMs = Date.now()) {
  const sub = user?.vipSubscription;
  if (!sub?.autoRenew) return false;
  sub.autoRenew = false; sub.endedAt = new Date(nowMs).toISOString(); sub.endReason = reason;
  return true;
}
function renewVips(db, nowMs = Date.now()) {
  // Nothing is charged while the Shop is paused for maintenance.
  if (require('./store').featurePaused(db, 'shop')) return false;
  let changed = false;
  for (const u of db.users || []) {
    const sub = u.vipSubscription;
    if (!sub?.autoRenew) continue;
    const until = Date.parse(u.vipUntil || 0) || 0;
    // A subscription from before renewFrom was recorded renews the VIP running now (if any).
    if (sub.renewFrom === undefined) { sub.renewFrom = until > nowMs ? u.vipUntil : null; changed = true; }
    if (until > nowMs + 3600000) continue;
    // Only the VIP period the player paid for (or chose to renew), ending now or a few days ago,
    // renews. Not a player who never had it, VIP that was refunded or removed (it ends earlier
    // than that period), or VIP that ended long ago; and never a banned or suspended account.
    const from = Date.parse(sub.renewFrom || 0) || 0;
    const why = !from || !until || until < from || until < nowMs - VIP_RENEW_GRACE_MS ? 'there is no VIP period to renew' : u.bannedAt || u.accountStanding === 'suspended' ? 'the account is suspended' : '';
    if (why) {
      stopVipRenewal(u, why, nowMs);
      notify(db, u.id, 'shop', 'VIP renewal stopped', 'Automatic VIP renewal is off because ' + why + '. Nothing was charged.', '/shop?tab=vip');
      changed = true;
      continue;
    }
    if (u.accountStanding === 'restricted') continue;
    if (sub.lastAttemptAt && nowMs - Date.parse(sub.lastAttemptAt) < 86400000) continue;
    sub.lastAttemptAt = new Date(nowMs).toISOString();
    // One renewal per VIP period. A renewal the owner refunded puts vipUntil back, so the key
    // also counts the player's refunded VIP sales: renewing that period again is a new purchase.
    const refunded = require('./economy').sales(db).filter((o) => o.userId === u.id && o.sku === 'vip' && o.status === 'refunded').length;
    const r = buyVip(db, u, nowMs, { payWith: sub.payWith, requestKey: 'vip-renew:' + u.id + ':' + (u.vipUntil || 'start') + (refunded ? ':r' + refunded : '') });
    if (r.error) {
      sub.failures = Number(sub.failures || 0) + 1;
      if (sub.failures >= 3) { sub.autoRenew = false; sub.endedAt = new Date(nowMs).toISOString(); sub.endReason = 'payment failed 3 times'; }
      notify(db, u.id, 'shop', 'VIP renewal failed', r.error + (sub.autoRenew ? ' We will try again tomorrow.' : ' Automatic renewal is now off.'), '/shop?tab=vip');
    } else { sub.failures = 0; sub.renewals = Number(sub.renewals || 0) + 1; }
    changed = true;
  }
  return changed;
}

// Direct money purchases (lib/payments.js products) deliver and take back through these.
function deliverSku(db, user, sku) {
  if (sku === 'vip') return extendVip(user, shopSettings(db).vipDays);
  const m = /^item:([a-z]+):([A-Za-z0-9_-]+)$/.exec(String(sku || ''));
  const item = m && findItem(m[1], m[2]);
  if (!item) throw new Error('unknown product ' + sku);
  if (owns(user, item)) throw new Error('already owned');
  giveItem(user, item);
}
// Takes a refunded product back: an item leaves the locker; VIP loses the days not used yet.
function revokeSku(db, user, sku, saleRecord = null, nowMs = Date.now()) {
  if (sku === 'vip') {
    const days = saleRecord?.deferDays || shopSettings(db).vipDays;
    const until = Date.parse(user.vipUntil || 0) || 0;
    user.vipUntil = new Date(Math.max(nowMs, until - days * 86400000)).toISOString();
    // A refunded VIP is never bought again by automatic renewal.
    stopVipRenewal(user, 'VIP was refunded', nowMs);
    return;
  }
  const m = /^item:([a-z]+):([A-Za-z0-9_-]+)$/.exec(String(sku || ''));
  const item = m && findItem(m[1], m[2]);
  if (m && m[1] === 'sticker') { user.ownedStickers = (user.ownedStickers || []).filter((x) => x !== m[2]); return; }
  if (!item) return;
  const field = LOCKER_FIELD[item.type];
  user[field] = (user[field] || []).filter((x) => x !== item.id);
}

// Reminds VIP players 3 days before VIP ends (once per VIP period).
function vipReminders(db, nowMs = Date.now()) {
  let changed = false;
  for (const u of db.users || []) {
    const until = Date.parse(u.vipUntil || 0);
    if (!until || until <= nowMs || until - nowMs > 3 * 86400000 || u.vipReminderFor === u.vipUntil) continue;
    u.vipReminderFor = u.vipUntil;
    notify(db, u.id, 'shop', 'VIP ends soon', 'Your VIP ends in less than 3 days. Renew it in the Shop to keep your gold name and tips.', '/shop?tab=vip');
    changed = true;
  }
  return changed;
}

// ---------- Prices and VIP limits (Admin → Platform → Shop & VIP) ----------
const SHOP_DEFAULTS = {
  vipCents: 300, vipDays: 30, vipMatchLimit: 3, normalMatchLimit: 1,
  streakShieldCents: 150, streakShieldMax: 3,
  resetStatsCents: 200, resetEarningsCents: 300, resetAllCents: 400, unlinkCents: 300, resetCooldownDays: 30,
  stickerSendSeconds: 8
};
function shopSettings(db) {
  const saved = db?.settings?.shop || {};
  const out = {};
  for (const [key, value] of Object.entries(SHOP_DEFAULTS)) {
    const n = Number(saved[key]);
    out[key] = Number.isFinite(n) && n >= 0 ? n : value;
  }
  return out;
}

// VIP perk: a style for the gold username, chosen in Settings.
const VIP_NAME_STYLES = [['gold', 'Gold shine'], ['ice', 'Ice'], ['flame', 'Flame'], ['aurora', 'Aurora']];
function vipNameStyle(user) {
  const key = String(user?.vipNameStyle || 'gold');
  return VIP_NAME_STYLES.some(([k]) => k === key) ? key : 'gold';
}
// Victory and Defeat unlock 2 minutes after the start for everyone (no VIP head start). The result
// deadline after the first report (5 minutes, 3 when anyone in the match has VIP) is in lib/disputes.js.
function reportOpensAt(db, match) {
  return Date.parse(match.resultAvailableAt || 0) || 0;
}
// Everything VIP gives, in the order the perks page shows it.
function vipPerks(db) {
  const s = shopSettings(db);
  return [
    ['tips', 'Tip and Gift', 'Send Tokens to other players (up to ' + money(TIP_DAILY_LIMIT_CENTS) + ' a day) and buy Shop items or stickers as gifts for them.'],
    ['name', 'Shiny golden username', 'Your username shines in gold everywhere on TokenBlox: matches, chat, leaderboards and your profile.'],
    ['display', 'Customise Display Name', 'Change your display name whenever you like (no 7-day wait) and pick a name style: Gold shine, Ice, Flame or Aurora.'],
    ['giveaways', 'Giveaways', 'Enter VIP giveaways for free Tokens. Winners are drawn automatically when a giveaway ends.'],
    ['support', 'Priority Support', 'Your support tickets go to the top of the staff queue and are marked VIP, on the website and in Discord.'],
    ['autowin', 'Faster Result Deadline', 'When anyone in your match has VIP, the other team has 3 minutes to report the result instead of 5. After that, the reported result counts.'],
    ['matches', 'Multiple Matches at the Same Time', 'Have up to ' + s.vipMatchLimit + ' unfinished matches at once. Without VIP it is ' + s.normalMatchLimit + '.']
  ];
}

// How many unfinished (non-tournament) matches a player may have at once.
function matchLimitFor(db, user, nowMs = Date.now()) {
  const s = shopSettings(db);
  if (user?.isAdmin) return Math.max(1, s.vipMatchLimit);
  return Math.max(1, isVip(user, nowMs) ? s.vipMatchLimit : s.normalMatchLimit);
}

// ---------- Stickers (match chat only) ----------
const { STICKERS, sticker } = require('./stickers');
function ownsSticker(user, stickerId) {
  return user?.staffRole === 'owner' || (user?.ownedStickers || []).includes(stickerId);
}
function ownedStickers(user) {
  return STICKERS.filter((x) => ownsSticker(user, x.id));
}
function buySticker(db, user, stickerId, opts = {}) {
  const item = sticker(stickerId);
  if (!item) return { error: 'That sticker is not in the shop.' };
  if (ownsSticker(user, item.id)) return { error: 'You already own the ' + item.name + ' sticker.' };
  const shopItem = catalog('sticker').find((x) => x.id === item.id);
  if (!onSale(shopItem, Date.now(), db)) return { error: 'The ' + item.name + ' sticker is not in the shop right now. It may come back in a later rotation.' };
  const priceCents = priceFor(shopItem, Date.now(), db).priceCents;
  const changed = priceChanged(opts.confirmedPriceCents, priceCents, 'the ' + item.name + ' sticker', { db, userId: user.id, requestKey: opts.requestKey });
  if (changed) return changed;
  const r = sale(db, user, { sku: 'item:sticker:' + item.id, name: item.name + ' sticker', priceCents, category: 'shop', type: 'shop_purchase', note: 'Shop: ' + item.name + ' sticker', deliver: () => { user.ownedStickers = Array.isArray(user.ownedStickers) ? user.ownedStickers : []; user.ownedStickers.push(item.id); } }, opts);
  if (r.error) return r;
  audit(db, { actorUserId: user.id, action: 'shop_sticker_bought', targetType: 'user', targetId: user.id, after: { stickerId: item.id, priceCents, orderId: r.order.id } });
  notify(db, user.id, 'shop', 'New sticker: ' + item.name, 'Use it in match chat with the sticker button next to Send.', '/shop?tab=stickers');
  return { ok: true, item, priceCents, order: r.order };
}

// ---------- Gifts (VIP only) ----------
// A VIP buys a profile item or a sticker for another player. Same price as buying it.
function giftItem(db, sender, recipient, kind, itemId, { sharedNetwork = false, nowMs = Date.now(), payWith = 'tokens', requestKey = null, confirmedPriceCents } = {}) {
  if (!isVip(sender, nowMs)) return { error: 'VIP membership is required to send gifts.', code: 'vip' };
  if (!recipient || recipient.bannedAt) return { error: 'That player cannot receive gifts.' };
  if (recipient.id === sender.id) return { error: 'Buy it for yourself from the Shop instead.' };
  if (sharedNetwork) return { error: 'Gifts between these accounts are not allowed. If you think this is a mistake, contact Support.' };
  let name, priceCents, give;
  if (kind === 'sticker') {
    const item = sticker(itemId);
    const shopItem = item && catalog('sticker').find((x) => x.id === item.id);
    if (!item || !onSale(shopItem, nowMs, db)) return { error: 'That sticker is not in the shop right now.' };
    if (ownsSticker(recipient, item.id)) return { error: '@' + recipient.username + ' already has the ' + item.name + ' sticker.' };
    name = item.name + ' sticker'; priceCents = priceFor(shopItem, nowMs, db).priceCents;
    give = () => { recipient.ownedStickers = Array.isArray(recipient.ownedStickers) ? recipient.ownedStickers : []; recipient.ownedStickers.push(item.id); };
  } else {
    const item = findItem(kind, itemId);
    if (!item || !onSale(item, nowMs, db)) return { error: 'That item is not in the shop right now.' };
    if (owns(recipient, item)) return { error: '@' + recipient.username + ' already owns ' + item.name + '.' };
    name = item.name; priceCents = priceFor(item, nowMs, db).priceCents;
    give = () => { const field = LOCKER_FIELD[item.type]; recipient[field] = Array.isArray(recipient[field]) ? recipient[field] : []; recipient[field].push(item.id); };
  }
  const changed = priceChanged(confirmedPriceCents, priceCents, name, { db, userId: sender.id, requestKey });
  if (changed) return changed;
  const r = sale(db, sender, { sku: 'item:' + kind + ':' + itemId, name: name + ' (gift for @' + recipient.username + ')', priceCents, category: 'gifts', type: 'shop_gift', recipientId: recipient.id, note: 'Gift for @' + recipient.username + ': ' + name, deliver: give }, { payWith, requestKey });
  if (r.error) return r;
  audit(db, { actorUserId: sender.id, action: 'shop_gift_sent', targetType: 'user', targetId: recipient.id, after: { kind, itemId, priceCents, orderId: r.order.id } });
  notify(db, recipient.id, 'shop', 'You got a gift', '@' + sender.username + ' gave you ' + name + '.', kind === 'sticker' ? '/shop?tab=stickers' : '/profile?customize=1');
  return { ok: true, name, priceCents };
}

// ---------- Profile Tools ----------
// Paid resets and the game-account unlink. Resets do not delete anything: match history and
// the ledger stay for staff; stats or earnings simply count again from now. Rank rating is
// never reset, so nobody can drop back to an easier rank.
const TOOLS = [
  { id: 'reset_stats', name: 'Reset Stats', priceKey: 'resetStatsCents', text: 'Reset your match stats, including wins, losses, matches played and your streak.' },
  { id: 'reset_earnings', name: 'Reset Earnings', priceKey: 'resetEarningsCents', text: 'Reset your profits and platform earnings for a fresh start.' },
  { id: 'reset_all', name: 'Reset All', priceKey: 'resetAllCents', text: 'Reset both your stats and your earnings for a complete new start.' },
  { id: 'unlink_game', name: 'Unlink Game Account', priceKey: 'unlinkCents', text: 'Unlink your Roblox account so you can link a different one (24-hour wait before the new link).' },
  { id: 'streak_shield', name: 'Streak Shield', priceKey: 'streakShieldCents', text: 'Keeps your win streak the next time you lose. Used up automatically.' }
];
function toolPrice(db, toolId) {
  const tool = TOOLS.find((t) => t.id === toolId);
  return tool ? shopSettings(db)[tool.priceKey] : null;
}
function resetWaitMs(db, user, nowMs = Date.now()) {
  const last = Date.parse(user.lastResetAt || 0) || 0;
  return Math.max(0, last + shopSettings(db).resetCooldownDays * 86400000 - nowMs);
}
function useTool(db, user, toolId, nowMs = Date.now(), opts = {}) {
  const tool = TOOLS.find((t) => t.id === toolId);
  if (!tool || tool.id === 'unlink_game') return { error: 'That tool is not available here.' };
  const settings = shopSettings(db), priceCents = settings[tool.priceKey];
  const changed = priceChanged(opts.confirmedPriceCents, priceCents, tool.name, { db, userId: user.id, requestKey: opts.requestKey });
  if (changed) return changed;
  if (tool.id === 'streak_shield') {
    if (Number(user.streakShields || 0) >= settings.streakShieldMax) return { error: 'You can hold up to ' + settings.streakShieldMax + ' Streak Shields.' };
  } else {
    const wait = resetWaitMs(db, user, nowMs);
    if (wait > 0) return { error: 'You can reset again in ' + Math.ceil(wait / 86400000) + ' day' + (Math.ceil(wait / 86400000) === 1 ? '' : 's') + '.' };
  }
  const before = { statsResetAt: user.statsResetAt || null, earningsResetAt: user.earningsResetAt || null, streakShields: Number(user.streakShields || 0) };
  const at = new Date(nowMs).toISOString();
  const r = sale(db, user, { sku: 'tool:' + tool.id, name: tool.name, priceCents, category: 'services', type: 'shop_tool', note: 'Shop: ' + tool.name, deliver: () => {
    if (tool.id === 'streak_shield') user.streakShields = Number(user.streakShields || 0) + 1;
    if (tool.id === 'reset_stats' || tool.id === 'reset_all') user.statsResetAt = at;
    if (tool.id === 'reset_earnings' || tool.id === 'reset_all') user.earningsResetAt = at;
    if (tool.id !== 'streak_shield') user.lastResetAt = at;
  } }, opts);
  if (r.error) return r;
  audit(db, { actorUserId: user.id, action: 'shop_tool_used', targetType: 'user', targetId: user.id, before, after: { tool: tool.id, priceCents, statsResetAt: user.statsResetAt || null, earningsResetAt: user.earningsResetAt || null, streakShields: Number(user.streakShields || 0) } });
  notify(db, user.id, 'shop', tool.name + ' done', tool.id === 'streak_shield' ? 'You now hold ' + user.streakShields + ' Streak Shield' + (user.streakShields === 1 ? '' : 's') + '.' : 'Your ' + (tool.id === 'reset_all' ? 'stats and earnings count' : tool.id === 'reset_stats' ? 'stats count' : 'earnings count') + ' again from now.', '/profile');
  return { ok: true, tool, priceCents };
}

// ---------- Tips ----------
function tipsSentToday(db, userId, nowMs = Date.now()) {
  const day = dayKey(nowMs);
  return (db.ledger || []).filter((e) => e.userId === userId && e.type === 'tip_sent' && String(e.createdAt || '').slice(0, 10) === day)
    .reduce((sum, e) => sum + Math.abs(Number(e.amountCents || 0)), 0);
}

// requestKey (a one-time key from the form) makes a double click or a retried request a no-op.
function sendTip(db, sender, recipient, amountCents, { sharedNetwork = false, nowMs = Date.now(), requestKey = null } = {}) {
  const cents = Math.round(Number(amountCents));
  // With a request key the tip id is derived from it, so a repeat finds the tip already sent.
  const keyedId = requestKey ? 'tip_' + require('crypto').createHash('sha256').update(sender.id + ':' + String(requestKey).slice(0, 80)).digest('hex').slice(0, 16) : null;
  if (keyedId) { const done = db.ledger.find((e) => e.type === 'tip_sent' && e.userId === sender.id && e.tipId === keyedId); if (done) return { ok: true, duplicate: true, amountCents: db.ledger.filter((e) => e.groupId === done.groupId).reduce((s, e) => s - Number(e.amountCents), 0), at: done.createdAt }; }
  if (!isVip(sender, nowMs)) return { error: 'VIP membership is required to send tips.', code: 'vip' };
  if (require('./payments').onHold(db, sender.id)) return { error: 'Your account has a payment hold. Contact support.' };
  if (!recipient || recipient.bannedAt) return { error: 'That player cannot receive tips.' };
  if (recipient.id === sender.id) return { error: 'You cannot tip yourself.' };
  if (['restricted', 'suspended'].includes(String(sender.accountStanding || ''))) return { error: 'Your account cannot send tips right now.' };
  if (Date.parse(sender.createdAt || 0) > nowMs - TIP_MIN_ACCOUNT_AGE_DAYS * 86400000) return { error: 'New accounts can send tips after ' + TIP_MIN_ACCOUNT_AGE_DAYS + ' days.' };
  if (!Number.isFinite(cents) || cents < TIP_MIN_CENTS) return { error: 'The smallest tip is ' + money(TIP_MIN_CENTS) + '.' };
  const finance = require('./finance');
  const canTip = finance.spendable(db, sender.id, ['promo', 'funded']);
  if (cents > canTip) return { error: 'You only have ' + money(canTip) + ' you can tip (Pending Tokens can\'t be passed on).' };
  const left = TIP_DAILY_LIMIT_CENTS - tipsSentToday(db, sender.id, nowMs);
  if (cents > left) return { error: left > 0 ? 'You can tip ' + money(left) + ' more today (limit ' + money(TIP_DAILY_LIMIT_CENTS) + ' a day).' : 'You reached today\'s tip limit of ' + money(TIP_DAILY_LIMIT_CENTS) + '.' };
  if (sharedNetwork) return { error: 'Tips between these accounts are not allowed. If you think this is a mistake, contact Support.' };
  const tipId = keyedId || id('tip');
  // A tip is a transfer: legacy Tokens arrive as legacy, backed Tokens arrive backed and their
  // $1-per-Token backing moves with them. Nothing is created or lost.
  finance.transfer(db, { fromId: sender.id, toId: recipient.id, amountCents: cents, outType: 'tip_sent', inType: 'tip_received', note: 'Tip to @' + recipient.username, inNote: 'Tip from @' + sender.username, tipId });
  audit(db, { actorUserId: sender.id, action: 'tip_sent', targetType: 'user', targetId: recipient.id, after: { amountCents: cents, tipId } });
  notify(db, recipient.id, 'tip_received', 'You got a tip', '@' + sender.username + ' tipped you ' + money(cents) + '.', '/transactions');
  return { ok: true, amountCents: cents, at: now() };
}

module.exports = { sortLocker, LOCKER_ORDER, SHOP_SLOTS, catalog, LEGACY_AVATARS, fxClass, backgroundFx, titleHtml, rarityLabel, ROTATION_TYPES, ROTATION_DEFAULTS, rotationSettings, rotationWindow, lineup, onSale, basePrice, itemKey, itemStatus, validTimeZone, dayKey, extendVip, setVipAutoRenew, stopVipRenewal, renewVips, deliverSku, revokeSku, giveItem, BACKGROUND_CSS, CUSTOM_BG_FILE, registerCustomBackgrounds, backgroundCss,
  RARITIES, ITEMS, VIP_PRICE_CENTS, VIP_DAYS, TIP_MIN_CENTS, TIP_DAILY_LIMIT_CENTS, TIP_MIN_ACCOUNT_AGE_DAYS, FEATURED_DISCOUNT_PERCENT, LOCKER_FIELD,
  findItem, rarityOf, avatarArt, featuredItems, priceFor, nextResetIso, isVip, owns, buyItem, buyVip, vipReminders, tipsSentToday, sendTip,
  SHOP_DEFAULTS, shopSettings, matchLimitFor, STARTER_AVATARS, randomStarterAvatar, allCosmetics, VIP_NAME_STYLES, vipNameStyle, reportOpensAt, vipPerks, STICKERS, ownsSticker, ownedStickers, buySticker, giftItem, TOOLS, toolPrice, resetWaitMs, useTool
};
