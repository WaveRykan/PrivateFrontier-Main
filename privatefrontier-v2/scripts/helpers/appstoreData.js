'use strict';
// Release B2-0 test data for the app store tests: random databases with awkward values in every
// place a record can hold them (shared by appstore-smoke.js and appstore-pg-smoke.js).
function randomValue(depth, rnd) {
  const pick = rnd() * (depth > 3 ? 6 : 10) | 0;
  const strs = ['', 'a"b\\c', 'línea\nnueva\ttab', '日本語', 'emoji 🎮🔥', '  ', '</script>', 'nul\u0000byte', 'null', '{"x":1}', ' '.repeat(3)];
  switch (pick) {
    case 0: return null;
    case 1: return rnd() < 0.5;
    case 2: return [0, -1, 1e21, 1.5e-7, 123456789012345, -0.25, Number.MAX_SAFE_INTEGER][rnd() * 7 | 0];
    case 3: case 4: return strs[rnd() * strs.length | 0];
    case 5: return new Date(1e12 + rnd() * 1e12).toISOString();
    case 6: case 7: return Array.from({ length: rnd() * 4 | 0 }, () => randomValue(depth + 1, rnd));
    default: { const o = {}; for (let i = 0, n = rnd() * 5 | 0; i < n; i++) o[['k', 'ключ', 'x y', '0', 'createdAt', '__proto_', 'id2'][rnd() * 7 | 0] + i] = randomValue(depth + 1, rnd); return o; }
  }
}
function randomDb(seed) {
  let s = seed;
  const rnd = () => { s = (s * 1103515245 + 12345) % 2147483648; return s / 2147483648; };
  const rec = (prefix, i, extra = {}) => ({ id: prefix + '_' + seed + '_' + i, ...Object.fromEntries(Array.from({ length: rnd() * 6 | 0 }, (_, k) => ['f' + k, randomValue(0, rnd)])), ...extra });
  const db = { schemaVersion: 9, z_unknown_key: randomValue(0, rnd) };
  db.users = Array.from({ length: 20 }, (_, i) => rec('usr', i, { username: 'P' + i, discordId: String(1e17 + i), createdAt: rnd() < 0.8 ? new Date(1.6e12 + i * 1e7).toISOString() : 'not a date', rating: rnd() < 0.5 ? 1000 + i : null }));
  db.matches = Array.from({ length: 15 }, (_, i) => rec('mat', i, { status: ['waiting', 'settled', 'active'][i % 3], creatorId: 'usr_' + seed + '_' + i, creatorPlayerIds: ['usr_' + seed + '_' + i, 'usr_' + seed + '_' + i], joinerPlayerIds: i % 2 ? ['usr_' + seed + '_' + (i + 1)] : [], ...(i % 4 === 0 ? {} : { events: Array.from({ length: rnd() * 5 | 0 }, () => (rnd() < 0.2 ? randomValue(1, rnd) : { type: 'x', createdAt: new Date().toISOString(), v: randomValue(1, rnd) })) }), ...(i % 5 === 0 ? { chat: 'not a list' } : { chat: [] }) }));
  db.supportRequests = Array.from({ length: 4 }, (_, i) => rec('sup', i, { messages: Array.from({ length: i }, (_, k) => ({ id: 'm' + k, discordMessageId: k % 2 ? String(1e18 + k) : undefined, content: randomValue(1, rnd) })) }));
  db.notifications = Array.from({ length: 30 }, (_, i) => rec('ntf', i, { userId: 'usr_' + seed + '_' + (i % 20) }));
  db.sessions = []; db.auditLog = [rec('aud', 0)];
  db.referrals = Array.from({ length: 3 }, (_, i) => rec('ref', i));
  db.bannedIps = ['203.0.113.1', { ip: '198.51.100.2' }]; // not addressable by id: kept whole
  db.playerMarkers = [rec('pm', 0), rec('pm', 0)];        // duplicate ids: kept whole
  db.settings = { regions: ['EU'], finance: { feePercent: 3 }, games: [{ id: 'g' }], countries: { IL: { site: true } }, deep: randomValue(0, rnd) };
  db.ledger = [{ id: 'l1', amountCents: 5 }];
  db.finance = { journal: [] };
  db.giftCards = [];
  return JSON.parse(JSON.stringify(db)); // the file form (undefined dropped), like db.json
}

module.exports = { randomDb, randomValue };
