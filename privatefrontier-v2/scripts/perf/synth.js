'use strict';
// Synthetic TokenBlox data for performance tests (Release B). Builds the preview dummy data
// and adds N synthetic players with a realistic amount of history each, plus one signed-in
// session per player. Only ever writes into the folder it is given; never real data.
//
//   node scripts/perf/synth.js <appDir> <users> [outFile]
//
// Per player (averages): 2 settled matches, 5 ledger entries, 3 notifications, 1 session.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Synthetic player number i has this id (scripts refer to players by number).
const synthId = (i) => 'usr_s' + i.toString(16).padStart(14, '0');

module.exports = function buildSynthetic(appDir, users) {
  const { db, sessions, ids } = require(path.join(__dirname, '..', '..', 'preview', 'seed.js'))(appDir);
  const DAY = 86400000;
  const now = Date.now();
  const iso = (ms) => new Date(now - ms).toISOString();
  const hash = require(path.join(appDir, 'lib', 'auth.js')).hashToken; // the server's own session hash
  const regions = ['EU', 'NA', 'ME', 'AS'];
  const tokens = [];
  const base = db.users.length;
  for (let i = 0; i < users; i++) {
    const id = synthId(i);
    const name = 'Synth' + i;
    db.users.push({
      id, username: name, displayName: name, discordId: String(500000000000000000n + BigInt(i)), discordUsername: name.toLowerCase(),
      isAdmin: false, createdAt: iso(30 * DAY + (i % 90) * DAY), starterCreditAt: iso(30 * DAY),
      onboarding: { completedAt: iso(29 * DAY), platform: i % 3 ? 'pc' : 'mobile', region: regions[i % 4] },
      connections: { roblox: { connected: true, userId: String(9000000 + i), username: name, profileUrl: 'https://www.roblox.com/users/' + (9000000 + i) + '/profile', connectedAt: iso(29 * DAY), verifiedVia: 'bloxlink' } },
      profileCosmetics: {}, knownIps: []
    });
    const token = 'synth-' + i.toString(36) + '-' + crypto.randomBytes(8).toString('hex');
    tokens.push(token);
    db.sessions.push({ id: 'ses_s' + i.toString(16), tokenHash: hash(token), userId: id, ip: null, userAgent: 'perf', lastSeenAt: new Date(now).toISOString(), createdAt: iso(DAY), expiresAt: new Date(now + 6 * DAY).toISOString() });
    db.ledger.push({ id: 'led_s' + i.toString(16) + 'a', userId: id, amountCents: 10000, type: 'test_credit', note: 'Synthetic balance', pool: 'promo', createdAt: iso(29 * DAY) });
    for (let n = 0; n < 3; n++) db.notifications.push({ id: 'ntf_s' + i.toString(16) + n, userId: id, type: n ? 'match_result' : 'system', title: 'Match finished', message: 'Your match was settled.', href: '/history', createdAt: iso(n * DAY), readAt: n ? iso(n * DAY) : null });
  }
  // Two settled 1v1 matches per player on average (each match has two players).
  const synth = db.users.slice(base);
  for (let i = 0; i < users; i++) {
    const a = synth[i], b = synth[(i * 7 + 1) % users];
    if (!b || a === b) continue;
    const mid = 'mat_s' + i.toString(16).padStart(12, '0');
    const at = iso((i % 60) * DAY / 2 + 3600000);
    db.matches.push({ id: mid, status: 'settled', mode: '1v1', game: 'rivals', region: 'EU', creatorId: a.id, joinerId: b.id, creatorPlayerIds: [a.id], joinerPlayerIds: [b.id], entryCents: 100, prizeType: 'legacy', winnerId: a.id, winnerPlayerIds: [a.id], createdAt: at, startedAt: at, settledAt: at, events: [{ type: 'created', at }, { type: 'settled', at }] });
    db.ledger.push({ id: 'led_s' + i.toString(16) + 'l', userId: a.id, matchId: mid, amountCents: -100, type: 'match_lock', pool: 'promo', createdAt: at });
    db.ledger.push({ id: 'led_s' + i.toString(16) + 'm', userId: b.id, matchId: mid, amountCents: -100, type: 'match_lock', pool: 'promo', createdAt: at });
    db.ledger.push({ id: 'led_s' + i.toString(16) + 'p', userId: a.id, matchId: mid, amountCents: 190, type: 'match_prize', pool: 'promo', createdAt: at });
  }
  db.settings.finance = { ...(db.settings.finance || {}), legacyTokensUsable: true };
  db.settings.progressionVersion = 1; // ratings already built (the one-time rebuild is not what we measure)
  return { db, sessions, ids, tokens, userIds: tokens.map((_, i) => synthId(i)) };
};
module.exports.synthId = synthId;

if (require.main === module) {
  const [appDir, users, out] = process.argv.slice(2);
  const t = Date.now();
  const { db, tokens } = module.exports(path.resolve(appDir), Number(users));
  const json = JSON.stringify(db, null, 2);
  fs.writeFileSync(out || path.join(appDir, 'data', 'db.json'), json);
  fs.writeFileSync((out || path.join(appDir, 'data', 'db.json')) + '.tokens.json', JSON.stringify(tokens));
  console.log(JSON.stringify({ users: db.users.length, matches: db.matches.length, ledger: db.ledger.length, notifications: db.notifications.length, sessions: db.sessions.length, mb: +(json.length / 1048576).toFixed(1), ms: Date.now() - t }));
}
