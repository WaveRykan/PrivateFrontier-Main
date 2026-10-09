// Shop (profile items), VIP membership and Tips. Items cost Tokens (0.5–5), go straight into
// the player's profile locker, and every purchase or tip is a ledger entry.
const { id, now, money, userBalance, appendLedger, audit, notify } = require('./store');

const RARITIES = {
  common: { name: 'Common', order: 1 },
  uncommon: { name: 'Uncommon', order: 2 },
  rare: { name: 'Rare', order: 3 },
  epic: { name: 'Epic', order: 4 },
  legendary: { name: 'Legendary', order: 5 }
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
  { id: 'bg_royal', type: 'background', name: 'Royal Gold', rarity: 'legendary', priceCents: 1000 }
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
  bg_royal: 'radial-gradient(70% 80% at 50% 0%,rgba(255,224,138,.55) 0,transparent 60%),repeating-linear-gradient(45deg,rgba(255,211,77,.08) 0 10px,transparent 10px 20px),linear-gradient(160deg,#3a2400,#120b00)'
};
// Uploaded backgrounds (owner) live in settings.shop.customBackgrounds and are added to the
// catalog here, so buying, gifting and equipping work exactly like the built-in ones.
const CUSTOM_BG_FILE = /^bgc_[a-f0-9]{16}\.(png|jpg|webp)$/;
function registerCustomBackgrounds(db) {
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
const RARITY_BG = { common: ['#3a4250', '#1d222b'], uncommon: ['#1f6b52', '#0f2f25'], rare: ['#1d5fa8', '#0c2442'], epic: ['#6b34b8', '#2a1248'], legendary: ['#c98a00', '#4a2f00'] };
function face(eyes = '#1b1b1f', mouth = 'smile') {
  const m = mouth === 'flat' ? '<path d="M27 35h10" stroke="#1b1b1f" stroke-width="2.4" stroke-linecap="round"/>'
    : mouth === 'none' ? '' : '<path d="M27 33.5q5 4.5 10 0" stroke="#1b1b1f" stroke-width="2.4" fill="none" stroke-linecap="round"/>';
  return `<rect x="25.5" y="24" width="3.4" height="5.4" rx="1.7" fill="${eyes}"/><rect x="35.1" y="24" width="3.4" height="5.4" rx="1.7" fill="${eyes}"/>${m}`;
}
const head = (skin) => `<rect x="18" y="13" width="28" height="28" rx="6.5" fill="${skin}"/>`;
const torso = (shirt, extra = '') => `<rect x="12" y="45" width="40" height="24" rx="6" fill="${shirt}"/>${extra}`;
const AVATAR_ART = {
  blox_classic: () => torso('#2b7bd8') + head('#f5cd3b') + face(),
  blox_bacon: () => torso('#3a9b4f') + head('#f0c29a') + face() + '<path d="M16.5 22c0-7 6-11 15.5-11S47.5 15 47.5 22c-2 1.6-4 .4-5-1-1.6 2-4 2-5.5.3-1.6 1.9-4 1.9-5.5.2-1.6 1.7-4 1.7-5.4 0-1.4 1.6-3.6 1.6-5-.2-1 1.2-3 1.8-4.6.7z" fill="#7a4523"/>',
  blox_builder: () => torso('#f08a1c', '<rect x="23" y="45" width="5" height="24" fill="#ffe14d" opacity=".9"/><rect x="36" y="45" width="5" height="24" fill="#ffe14d" opacity=".9"/>') + head('#e2b386') + face() + '<path d="M18.5 21c0-8.5 6-12.5 13.5-12.5S45.5 12.5 45.5 21z" fill="#ffc21a"/><rect x="14" y="19.5" width="36" height="4" rx="2" fill="#e8a400"/><rect x="30.5" y="9" width="3" height="11" fill="#e8a400"/>',
  blox_zombie: () => torso('#5d4632', '<path d="M12 60l6-4 5 5 6-5 6 5 5-4 6 4 6-4v13H12z" fill="#3e2e20"/>') + head('#86b84a') + face('#2a0d0d', 'flat') + '<rect x="21" y="16" width="6" height="3" rx="1" fill="#5f8a2f"/><rect x="38" y="31" width="5" height="3" rx="1" fill="#5f8a2f"/>',
  blox_pirate: () => torso('#c62d35', '<rect x="12" y="51" width="40" height="4" fill="#f4f4f4"/><rect x="12" y="59" width="40" height="4" fill="#f4f4f4"/>') + head('#f0c29a') + face() + '<rect x="24" y="23.5" width="7" height="6.5" rx="2" fill="#151515"/><path d="M18 24l28-6" stroke="#151515" stroke-width="1.6"/><path d="M10 19c7-11 37-11 44 0-8 4-36 4-44 0z" fill="#1d1d1d"/><circle cx="32" cy="13.5" r="2.6" fill="#f2f2f2"/>',
  blox_ninja: () => torso('#25313a', '<rect x="12" y="53" width="40" height="4" fill="#c62d35"/>') + head('#25313a') + '<rect x="18" y="22" width="28" height="9.5" fill="#f0c29a"/>' + face('#1b1b1f', 'none') + '<rect x="16" y="17" width="32" height="3.5" rx="1.5" fill="#c62d35"/><path d="M47 18l7 3-7 1z" fill="#c62d35"/>',
  blox_knight: () => torso('#8f9ea8', '<path d="M32 45v24" stroke="#6d7c86" stroke-width="3"/>') + '<rect x="17" y="12" width="30" height="30" rx="7" fill="#b9c6ce"/><rect x="21" y="23.5" width="22" height="5" rx="2" fill="#1e252b"/><path d="M32 12v30" stroke="#93a2ab" stroke-width="2"/><path d="M28 12c0-6 3-9 9-9-1 4-2 6-5 9z" fill="#d32f3a"/>',
  blox_astro: () => torso('#e9eef2', '<rect x="36" y="51" width="9" height="6" rx="1.5" fill="#2b7bd8"/>') + '<circle cx="32" cy="28" r="18" fill="#f4f7f9"/><rect x="20" y="19" width="24" height="18" rx="8" fill="#1a3b66"/><path d="M24 23c3-2 7-2 9-1" stroke="#9fd3ff" stroke-width="2.4" stroke-linecap="round" fill="none"/>',
  blox_robot: () => torso('#55697a', '<circle cx="32" cy="55" r="4" fill="#00e5ff"/>') + '<rect x="18" y="14" width="28" height="27" rx="5" fill="#8396a6"/><rect x="23" y="22" width="7" height="5" rx="1.5" fill="#00e5ff"/><rect x="34" y="22" width="7" height="5" rx="1.5" fill="#00e5ff"/><path d="M25 34h14M25 34v2M29 34v2M33 34v2M37 34v2" stroke="#2c3a46" stroke-width="2"/><path d="M32 14V7" stroke="#8396a6" stroke-width="2.4"/><circle cx="32" cy="6" r="2.8" fill="#ff5a5f"/>',
  // Free starter avatars (common): every new player gets one of these at random.
  starter_cap: () => torso('#d64545') + head('#f0c29a') + face() + '<path d="M17.5 21c0-8 6.5-12 14.5-12s14.5 4 14.5 12z" fill="#d64545"/><rect x="30" y="18.5" width="22" height="3.6" rx="1.8" fill="#a83232"/>',
  starter_headset: () => torso('#2bb3a3') + head('#e2b386') + face() + '<path d="M16.5 27c0-11 7-16 15.5-16s15.5 5 15.5 16" stroke="#1f2a33" stroke-width="3" fill="none"/><rect x="13" y="24" width="6" height="10" rx="2.5" fill="#1f2a33"/><rect x="45" y="24" width="6" height="10" rx="2.5" fill="#1f2a33"/><path d="M15.5 33q2 6 9 6" stroke="#1f2a33" stroke-width="2" fill="none"/>',
  starter_beanie: () => torso('#7b5cd6') + head('#f5cd3b') + face() + '<path d="M17.5 22c0-8.5 6.5-13 14.5-13s14.5 4.5 14.5 13z" fill="#7b5cd6"/><rect x="17" y="19" width="30" height="4.5" rx="2" fill="#5a3fb0"/><circle cx="32" cy="8.5" r="3.2" fill="#c9b8ff"/>',
  starter_glasses: () => torso('#f08a1c') + head('#c98f63') + face('#1b1b1f', 'smile') + '<rect x="22.5" y="22" width="9" height="8" rx="2.5" fill="none" stroke="#1b1b1f" stroke-width="2"/><rect x="32.5" y="22" width="9" height="8" rx="2.5" fill="none" stroke="#1b1b1f" stroke-width="2"/><path d="M31.5 25h1" stroke="#1b1b1f" stroke-width="2"/><path d="M18 16c3-4 8-5 14-5s11 1 14 5" stroke="#3b2414" stroke-width="5" fill="none"/>',
  starter_bandana: () => torso('#3a9b4f') + head('#f0c29a') + face() + '<rect x="17.5" y="15" width="29" height="6" rx="2" fill="#2f6fd6"/><circle cx="23" cy="18" r="1" fill="#fff"/><circle cx="30" cy="18" r="1" fill="#fff"/><circle cx="37" cy="18" r="1" fill="#fff"/><path d="M46 17l7-3-2 7z" fill="#2f6fd6"/>',
  blox_king: () => torso('#6c2bb0', '<path d="M12 50h40" stroke="#ffcf3d" stroke-width="3"/><path d="M32 45v24" stroke="#ffcf3d" stroke-width="2.4"/>') + head('#f5cd3b') + face() + '<path d="M17.5 17l4-9 5.5 6 5-8 5 8 5.5-6 4 9z" fill="#ffcf3d" stroke="#d99a00" stroke-width="1"/><circle cx="32" cy="12" r="1.8" fill="#e53935"/><circle cx="23.5" cy="14" r="1.4" fill="#29b6f6"/><circle cx="40.5" cy="14" r="1.4" fill="#29b6f6"/>'
};
const STARTER_AVATARS = [
  { id: 'starter_cap', name: 'Cap Kid' }, { id: 'starter_headset', name: 'Headset Gamer' }, { id: 'starter_beanie', name: 'Beanie' },
  { id: 'starter_glasses', name: 'Glasses' }, { id: 'starter_bandana', name: 'Bandana' }
];
function randomStarterAvatar() { return STARTER_AVATARS[require('crypto').randomInt(STARTER_AVATARS.length)].id; }

// Every avatar, title, border and sticker that exists, with a readable name. Used for the
// owner's locker, staff gifting and checks on what may be equipped.
const BASE_COSMETICS = {
  avatar: [['default', 'Default'], ['cyan', 'Cyan'], ['scarlet', 'Scarlet'], ['violet', 'Violet'], ['gold', 'Gold'], ['emerald', 'Emerald']],
  title: [['newbie', 'Newbie'], ['challenger', 'Challenger'], ['veteran', 'Veteran'], ['champion', 'Champion'], ['elite', 'Elite']],
  border: [['cyan', 'Cyan'], ['scarlet', 'Scarlet'], ['gold', 'Gold'], ['diamond', 'Diamond']]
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
  const [a, b] = RARITY_BG[rarityOf('avatar', itemId) || 'common'];
  const gid = 'g' + itemId.replace(/[^a-z]/g, '');
  return `<svg class="blox-art" viewBox="0 0 64 64" aria-hidden="true" focusable="false"><defs><linearGradient id="${gid}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient></defs><rect width="64" height="64" fill="url(#${gid})"/>${draw()}</svg>`;
}

// ---------- Daily featured row ----------
function dayKey(nowMs = Date.now()) { return new Date(nowMs).toISOString().slice(0, 10); }
function nextResetIso(nowMs = Date.now()) {
  const d = new Date(nowMs);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)).toISOString();
}
function featuredItems(nowMs = Date.now()) {
  // Same three items for everyone all day; one avatar, one title and one border.
  let seed = 0;
  for (const ch of dayKey(nowMs)) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
  const pick = (type, salt) => { const list = ITEMS.filter((x) => x.type === type); return list[(seed + salt) % list.length]; };
  return [pick('avatar', 7), pick('title', 3), pick('border', 11)].slice(0, FEATURED_COUNT);
}
function priceFor(item, nowMs = Date.now()) {
  const featured = featuredItems(nowMs).some((x) => x.type === item.type && x.id === item.id);
  if (!featured) return { priceCents: item.priceCents, featured: false };
  return { priceCents: Math.max(TIP_MIN_CENTS / 2, Math.round((item.priceCents * (100 - FEATURED_DISCOUNT_PERCENT)) / 100 / 5) * 5), featured: true, fullCents: item.priceCents };
}

// ---------- VIP ----------
function isVip(user, nowMs = Date.now()) { return Boolean(user && Date.parse(user.vipUntil || 0) > nowMs); }

function owns(user, item) { return (user[LOCKER_FIELD[item.type]] || []).includes(item.id); }

// Every purchase goes through economy.sell: one order with a request key (a double click or a
// retry is charged once), delivery in the same step (a failed delivery charges nothing), and
// the backed part becomes TokenBlox revenue once delivered (VIP: day by day as it is provided).
// opts: { payWith: 'tokens' | 'cash', requestKey }.
function sale(db, user, args, opts = {}) {
  return require('./economy').sell(db, user, { ...args, payWith: opts.payWith === 'cash' ? 'cash' : 'tokens', requestKey: opts.requestKey || null });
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
  const { priceCents } = priceFor(item, nowMs);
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
  const r = sale(db, user, { sku: 'vip', name: 'VIP for ' + vipDays + ' days', priceCents: vipCents, category: 'vip', deferDays: vipDays, type: 'vip_purchase', note: 'VIP for ' + vipDays + ' days', deliver: () => extendVip(user, vipDays, nowMs) }, opts);
  if (r.error) return r;
  if (opts.autoRenew !== undefined) user.vipSubscription = { ...(user.vipSubscription || {}), autoRenew: Boolean(opts.autoRenew), payWith: opts.payWith === 'cash' ? 'cash' : 'tokens', startedAt: user.vipSubscription?.startedAt || now(), failures: 0 };
  audit(db, { actorUserId: user.id, action: 'vip_bought', targetType: 'user', targetId: user.id, after: { vipUntil: user.vipUntil, orderId: r.order?.id || null, autoRenew: Boolean(user.vipSubscription?.autoRenew) } });
  notify(db, user.id, 'shop', 'You are VIP', 'VIP is active until ' + new Date(user.vipUntil).toUTCString().slice(5, 22) + ' UTC. ' + (user.vipSubscription?.autoRenew ? 'It renews automatically; cancel any time in the Shop.' : 'It does not renew by itself.'), '/shop?tab=vip');
  return { ok: true, vipUntil: user.vipUntil, order: r.order };
}
// VIP subscription: renews from the wallet when VIP ends, if the player turned renewal on.
// A failed payment retries once a day for 3 days, then renewal stops. Cancelling only stops
// future renewals; the period already paid for stays.
function setVipAutoRenew(db, user, on) {
  user.vipSubscription = { ...(user.vipSubscription || {}), autoRenew: Boolean(on), failures: 0, ...(on ? {} : { cancelledAt: now() }) };
  audit(db, { actorUserId: user.id, action: on ? 'vip_autorenew_on' : 'vip_autorenew_off', targetType: 'user', targetId: user.id });
  return { ok: true };
}
function renewVips(db, nowMs = Date.now()) {
  let changed = false;
  for (const u of db.users || []) {
    const sub = u.vipSubscription;
    if (!sub?.autoRenew) continue;
    const until = Date.parse(u.vipUntil || 0) || 0;
    if (until > nowMs + 3600000) continue;
    if (sub.lastAttemptAt && nowMs - Date.parse(sub.lastAttemptAt) < 86400000) continue;
    sub.lastAttemptAt = new Date(nowMs).toISOString();
    const r = buyVip(db, u, nowMs, { payWith: sub.payWith, requestKey: 'vip-renew:' + u.id + ':' + (u.vipUntil || 'start') });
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
  vipCents: 300, vipDays: 30, vipMatchLimit: 3, normalMatchLimit: 1, vipReportDelaySeconds: 60,
  streakShieldCents: 150, streakShieldMax: 3,
  resetStatsCents: 200, resetEarningsCents: 300, resetAllCents: 400, unlinkCents: 300, resetCooldownDays: 30,
  stickerSendSeconds: 8,
  // When only one captain reports, that report wins after this long (VIP reporters sooner).
  autoWinMinutes: 10, vipAutoWinMinutes: 5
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
// VIP perk: VIP captains can report a result sooner after the start.
// How long the other captain has to report after the first report, before it wins.
function autoWinMs(db, reporter, nowMs = Date.now()) {
  const s = shopSettings(db);
  return Math.max(1, isVip(reporter, nowMs) ? s.vipAutoWinMinutes : s.autoWinMinutes) * 60000;
}
function reportOpensAt(db, match, user, nowMs = Date.now()) {
  const normal = Date.parse(match.resultAvailableAt || 0) || 0;
  if (!normal || !isVip(user, nowMs) || !match.startedAt) return normal;
  return Math.min(normal, Date.parse(match.startedAt) + shopSettings(db).vipReportDelaySeconds * 1000);
}
// Everything VIP gives, in the order the perks page shows it.
function vipPerks(db) {
  const s = shopSettings(db);
  return [
    ['tips', 'Tip and Gift', 'Send Tokens to other players (up to ' + money(TIP_DAILY_LIMIT_CENTS) + ' a day) and buy Shop items or stickers as gifts for them.'],
    ['name', 'Shiny golden username', 'Your username shines in gold everywhere on TokenBlox: matches, chat, leaderboards and your profile.'],
    ['display', 'Customise Display Name', 'Change your display name whenever you like (no 7-day wait) and pick a name style: Gold shine, Ice, Flame or Aurora.'],
    ['report', 'Quicker Submission Time', 'Report your match result after ' + Math.round(s.vipReportDelaySeconds) + ' seconds instead of ' + Math.round(Number(db?.settings?.resultDelaySeconds || 120)) + '.'],
    ['giveaways', 'Giveaways', 'Enter VIP giveaways for free Tokens. Winners are drawn automatically when a giveaway ends.'],
    ['support', 'Priority Support', 'Your support tickets go to the top of the staff queue and are marked VIP, on the website and in Discord.'],
    ['autowin', 'Faster Unanswered Wins', 'If you report a result and the other side never answers, the win is yours after ' + s.vipAutoWinMinutes + ' minutes instead of ' + s.autoWinMinutes + '.'],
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
  const r = sale(db, user, { sku: 'item:sticker:' + item.id, name: item.name + ' sticker', priceCents: item.priceCents, category: 'shop', type: 'shop_purchase', note: 'Shop: ' + item.name + ' sticker', deliver: () => { user.ownedStickers = Array.isArray(user.ownedStickers) ? user.ownedStickers : []; user.ownedStickers.push(item.id); } }, opts);
  if (r.error) return r;
  audit(db, { actorUserId: user.id, action: 'shop_sticker_bought', targetType: 'user', targetId: user.id, after: { stickerId: item.id, priceCents: item.priceCents, orderId: r.order.id } });
  notify(db, user.id, 'shop', 'New sticker: ' + item.name, 'Use it in match chat with the sticker button next to Send.', '/shop?tab=stickers');
  return { ok: true, item, priceCents: item.priceCents, order: r.order };
}

// ---------- Gifts (VIP only) ----------
// A VIP buys a profile item or a sticker for another player. Same price as buying it.
function giftItem(db, sender, recipient, kind, itemId, { sharedNetwork = false, nowMs = Date.now(), payWith = 'tokens', requestKey = null } = {}) {
  if (!isVip(sender, nowMs)) return { error: 'VIP membership is required to send gifts.', code: 'vip' };
  if (!recipient || recipient.bannedAt) return { error: 'That player cannot receive gifts.' };
  if (recipient.id === sender.id) return { error: 'Buy it for yourself from the Shop instead.' };
  if (sharedNetwork) return { error: 'Gifts between accounts on the same internet connection are not allowed.' };
  let name, priceCents, give;
  if (kind === 'sticker') {
    const item = sticker(itemId);
    if (!item) return { error: 'That sticker is not in the shop.' };
    if (ownsSticker(recipient, item.id)) return { error: '@' + recipient.username + ' already has the ' + item.name + ' sticker.' };
    name = item.name + ' sticker'; priceCents = item.priceCents;
    give = () => { recipient.ownedStickers = Array.isArray(recipient.ownedStickers) ? recipient.ownedStickers : []; recipient.ownedStickers.push(item.id); };
  } else {
    const item = findItem(kind, itemId);
    if (!item) return { error: 'That item is not in the shop.' };
    if (owns(recipient, item)) return { error: '@' + recipient.username + ' already owns ' + item.name + '.' };
    name = item.name; priceCents = priceFor(item, nowMs).priceCents;
    give = () => { const field = LOCKER_FIELD[item.type]; recipient[field] = Array.isArray(recipient[field]) ? recipient[field] : []; recipient[field].push(item.id); };
  }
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
  if (cents > canTip) return { error: 'You only have ' + money(canTip) + ' you can tip (Tokens still clearing cannot be passed on).' };
  const left = TIP_DAILY_LIMIT_CENTS - tipsSentToday(db, sender.id, nowMs);
  if (cents > left) return { error: left > 0 ? 'You can tip ' + money(left) + ' more today (limit ' + money(TIP_DAILY_LIMIT_CENTS) + ' a day).' : 'You reached today\'s tip limit of ' + money(TIP_DAILY_LIMIT_CENTS) + '.' };
  if (sharedNetwork) return { error: 'Tips between accounts on the same internet connection are not allowed.' };
  const tipId = keyedId || id('tip');
  // A tip is a transfer: legacy Tokens arrive as legacy, backed Tokens arrive backed and their
  // $1-per-Token backing moves with them. Nothing is created or lost.
  finance.transfer(db, { fromId: sender.id, toId: recipient.id, amountCents: cents, outType: 'tip_sent', inType: 'tip_received', note: 'Tip to @' + recipient.username, inNote: 'Tip from @' + sender.username, tipId });
  audit(db, { actorUserId: sender.id, action: 'tip_sent', targetType: 'user', targetId: recipient.id, after: { amountCents: cents, tipId } });
  notify(db, recipient.id, 'tip_received', 'You got a tip', '@' + sender.username + ' tipped you ' + money(cents) + '.', '/transactions');
  return { ok: true, amountCents: cents, at: now() };
}

module.exports = { extendVip, setVipAutoRenew, renewVips, deliverSku, revokeSku, giveItem, BACKGROUND_CSS, CUSTOM_BG_FILE, registerCustomBackgrounds, backgroundCss,
  RARITIES, ITEMS, VIP_PRICE_CENTS, VIP_DAYS, TIP_MIN_CENTS, TIP_DAILY_LIMIT_CENTS, TIP_MIN_ACCOUNT_AGE_DAYS, FEATURED_DISCOUNT_PERCENT, LOCKER_FIELD,
  findItem, rarityOf, avatarArt, featuredItems, priceFor, nextResetIso, isVip, owns, buyItem, buyVip, vipReminders, tipsSentToday, sendTip,
  SHOP_DEFAULTS, shopSettings, matchLimitFor, autoWinMs, STARTER_AVATARS, randomStarterAvatar, allCosmetics, VIP_NAME_STYLES, vipNameStyle, reportOpensAt, vipPerks, STICKERS, ownsSticker, ownedStickers, buySticker, giftItem, TOOLS, toolPrice, resetWaitMs, useTool
};
