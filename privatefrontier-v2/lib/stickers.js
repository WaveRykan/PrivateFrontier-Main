// Match chat stickers: ten original meme-style stickers (blocky heads and bold captions).
// Bought in the Shop, used only in match chat. Each is a small inline SVG, so nothing is
// loaded from outside the site.

const face = (skin, eyes, mouth, extra = '') =>
  `<rect x="22" y="10" width="56" height="52" rx="12" fill="${skin}" stroke="#14141a" stroke-width="3"/>${eyes}${mouth}${extra}`;
const caption = (text, bg, fg = '#fff', size = 15) =>
  `<rect x="6" y="66" width="88" height="28" rx="8" fill="${bg}" stroke="#14141a" stroke-width="3"/><text x="50" y="${85 - (15 - size) / 3}" text-anchor="middle" font-family="Rubik,system-ui,sans-serif" font-weight="800" font-size="${size}" fill="${fg}">${text}</text>`;
const dotEyes = '<circle cx="40" cy="32" r="4.5" fill="#14141a"/><circle cx="60" cy="32" r="4.5" fill="#14141a"/>';
const svg = (inner) => `<svg viewBox="0 0 100 100" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">${inner}</svg>`;

const STICKERS = [
  { id: 'gg', name: 'GG', priceCents: 50, rarity: 'common',
    art: () => svg(face('#ffd8a8', dotEyes, '<path d="M38 46q12 10 24 0" stroke="#14141a" stroke-width="3.5" fill="none" stroke-linecap="round"/>', '<path d="M80 22l8-6M82 30l10-1" stroke="#ffc400" stroke-width="3" stroke-linecap="round"/>') + caption('GG', '#2ee6a6', '#062018', 18)) },
  { id: 'ez', name: 'EZ?', priceCents: 50, rarity: 'common',
    art: () => svg(face('#cfe8ff', '<path d="M34 30h12M54 30h12" stroke="#14141a" stroke-width="4" stroke-linecap="round"/>', '<path d="M40 48h22" stroke="#14141a" stroke-width="3.5" stroke-linecap="round"/>', '<path d="M30 20l14 4M70 20l-14 4" stroke="#14141a" stroke-width="3" stroke-linecap="round"/>') + caption('EZ?', '#00b8d9', '#001a20', 18)) },
  { id: 'skill_issue', name: 'Skill issue', priceCents: 100, rarity: 'uncommon',
    art: () => svg(face('#ffe1b3', '<circle cx="40" cy="32" r="5" fill="#fff" stroke="#14141a" stroke-width="2.5"/><circle cx="60" cy="32" r="5" fill="#fff" stroke="#14141a" stroke-width="2.5"/><circle cx="41" cy="33" r="2" fill="#14141a"/><circle cx="61" cy="33" r="2" fill="#14141a"/>', '<path d="M42 50q8-6 16 0" stroke="#14141a" stroke-width="3.5" fill="none" stroke-linecap="round"/>', '<path d="M70 14q6 4 2 10" stroke="#6ea8ff" stroke-width="3" fill="none"/>') + caption('SKILL ISSUE', '#7c5cff', '#fff', 12.5)) },
  { id: 'clutch', name: 'Clutch!', priceCents: 100, rarity: 'uncommon',
    art: () => svg(face('#ffd2a1', '<path d="M34 28l10 6M66 28l-10 6" stroke="#14141a" stroke-width="4" stroke-linecap="round"/>', '<path d="M38 46q12 12 24 0z" fill="#14141a"/>', '<path d="M12 18l8 4M10 34h8M88 18l-8 4M90 34h-8" stroke="#ff7a00" stroke-width="3" stroke-linecap="round"/>') + caption('CLUTCH!', '#ff7a00', '#1a0a00', 15)) },
  { id: 'rage_quit', name: 'Rage quit', priceCents: 150, rarity: 'rare',
    art: () => svg(face('#ff8a8a', '<path d="M32 26l14 8M68 26l-14 8" stroke="#14141a" stroke-width="4.5" stroke-linecap="round"/>', '<rect x="38" y="44" width="24" height="9" rx="3" fill="#fff" stroke="#14141a" stroke-width="3"/><path d="M44 44v9M50 44v9M56 44v9" stroke="#14141a" stroke-width="2"/>', '<path d="M18 8q4 6 0 10q-4 4 0 10M82 8q4 6 0 10q-4 4 0 10" stroke="#ff4d4d" stroke-width="3" fill="none"/>') + caption('RAGE QUIT', '#ff4d6a', '#fff', 13)) },
  { id: 'lag', name: 'Lag!', priceCents: 150, rarity: 'rare',
    art: () => svg(face('#d7d7e0', '<path d="M34 32h12" stroke="#14141a" stroke-width="4" stroke-linecap="round"/><circle cx="60" cy="32" r="5" fill="#14141a"/>', '<path d="M40 50q5-5 10 0t10 0" stroke="#14141a" stroke-width="3" fill="none" stroke-linecap="round"/>', '<path d="M74 4h16v6h-6v6h-6v6" stroke="#ff4d6a" stroke-width="3" fill="none"/><circle cx="18" cy="16" r="7" fill="none" stroke="#9d9da8" stroke-width="3" stroke-dasharray="6 4"/>') + caption('LAG!!', '#3a3a46', '#ff6b7d', 17)) },
  { id: 'sweaty', name: 'Sweaty', priceCents: 200, rarity: 'epic',
    art: () => svg(face('#ffcf99', '<path d="M34 34q6-6 12 0M54 34q6-6 12 0" stroke="#14141a" stroke-width="3.5" fill="none" stroke-linecap="round"/>', '<path d="M42 48h16" stroke="#14141a" stroke-width="3.5" stroke-linecap="round"/>', '<path d="M72 18q4 8 0 12q-4-4 0-12zM26 22q4 8 0 12q-4-4 0-12zM78 40q3 6 0 9q-3-3 0-9z" fill="#4fc3ff"/><rect x="22" y="14" width="56" height="7" fill="#ff3d6e"/>') + caption('SWEATY', '#4fc3ff', '#00131f', 15)) },
  { id: 'one_more', name: 'One more?', priceCents: 200, rarity: 'epic',
    art: () => svg(face('#ffe0bd', '<circle cx="40" cy="32" r="6" fill="#14141a"/><circle cx="60" cy="32" r="6" fill="#14141a"/><circle cx="42" cy="30" r="2" fill="#fff"/><circle cx="62" cy="30" r="2" fill="#fff"/>', '<path d="M44 48q6 4 12 0" stroke="#14141a" stroke-width="3" fill="none" stroke-linecap="round"/>', '<path d="M84 22a8 8 0 1 0-4 7" stroke="#2ee6a6" stroke-width="3.5" fill="none"/><path d="M80 31l2-6 5 4z" fill="#2ee6a6"/>') + caption('ONE MORE?', '#2ee6a6', '#062018', 13)) },
  { id: 'cope', name: 'Cope', priceCents: 300, rarity: 'legendary',
    art: () => svg(face('#f6c89f', '<path d="M34 34h12M54 34h12" stroke="#14141a" stroke-width="4" stroke-linecap="round"/><path d="M36 38q4 10 0 14" stroke="#4fc3ff" stroke-width="3" fill="none"/>', '<path d="M40 52q10-8 20 0" stroke="#14141a" stroke-width="3.5" fill="none" stroke-linecap="round"/>') + caption('COPE', '#ffc400', '#1a1300', 18)) },
  { id: 'built_different', name: 'Built different', priceCents: 300, rarity: 'legendary',
    art: () => svg(face('#ffd2a1', '<rect x="30" y="26" width="18" height="10" rx="2" fill="#14141a"/><rect x="52" y="26" width="18" height="10" rx="2" fill="#14141a"/><path d="M48 30h4" stroke="#14141a" stroke-width="3"/><path d="M34 28l5 0" stroke="#fff" stroke-width="2"/>', '<path d="M40 48q10 8 20-2" stroke="#14141a" stroke-width="3.5" fill="none" stroke-linecap="round"/>', '<path d="M50 2l3 6 7 1-5 5 1 7-6-3-6 3 1-7-5-5 7-1z" fill="#ffc400" stroke="#14141a" stroke-width="2"/>') + caption('BUILT DIFF', '#14141a', '#ffc400', 13)) }
];
const BY_ID = new Map(STICKERS.map((s) => [s.id, s]));

function sticker(id) {
  return BY_ID.get(String(id || '')) || null;
}
function stickerArt(id) {
  return sticker(id)?.art() || '';
}

module.exports = { STICKERS, sticker, stickerArt };
