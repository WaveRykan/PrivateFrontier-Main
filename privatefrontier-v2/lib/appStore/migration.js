// Release B2-0 (not active): import, export and verification of the app store, shared by the
// command-line tools (scripts/appstore-*.js) and the tests. Staging and tests only; refuses to
// run with NODE_ENV=production. Never writes db.json and never touches the finance tables.
const crypto = require('crypto');
const path = require('path');
const R = require('./rows');
const A = require('./pg');
const { TABLES } = require('./layout');

function assertNotProduction() {
  if (process.env.NODE_ENV === 'production') throw Object.assign(new Error('The app store tools are for isolated staging databases and tests only (NODE_ENV=production).'), { code: 'PRODUCTION' });
}
// A database that already holds money records is a production-like finance database: B2-0 never
// imports into it (B2-1 needs its own approval).
async function assertNoFinanceData(client) {
  const t = await client.query("SELECT to_regclass('public.fin_ledger') AS l, to_regclass('public.fin_journal') AS j");
  for (const name of ['fin_ledger', 'fin_journal']) {
    if (!t.rows[0][name === 'fin_ledger' ? 'l' : 'j']) continue;
    const n = Number((await client.query('SELECT count(*)::bigint AS n FROM public.' + name)).rows[0].n);
    if (n > 0) throw Object.assign(new Error('This database holds finance records (' + name + ': ' + n + ' rows). B2-0 imports only into an isolated staging database.'), { code: 'FINANCE_DATA' });
  }
}
function refuseLiveFile(file) {
  const live = path.resolve(require('../store').DB_FILE);
  if (file && path.resolve(file) === live) throw Object.assign(new Error('Refusing to use the live data file ' + live + '; work on a copy.'), { code: 'LIVE_FILE' });
}
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

// Imports a whole database into an EMPTY app schema in one transaction (all or nothing).
// The finance-data check runs before the schema is migrated, so a refused import creates no
// database objects; it runs again inside the import transaction, under the lock.
async function importDb(client, db, { note = null, allowFinanceData = false } = {}) {
  assertNotProduction();
  if (!allowFinanceData) await assertNoFinanceData(client);
  await A.migrate(client);
  const sets = R.toRowSets(db); // refuses reserved keys before anything is written
  const counts = Object.fromEntries(Object.entries(A.digest(sets)).map(([k, v]) => [k, v.count]));
  const source = sha256(JSON.stringify(db));
  const commitId = crypto.randomUUID();
  const result = await A.commit(client, A.fullChangeSet(sets), {
    kind: 'import', commitId,
    before: async (c) => {
      if (!allowFinanceData) await assertNoFinanceData(c);
      const n = await A.rowCount(c);
      if (n > 0) throw Object.assign(new Error('The app schema already holds ' + n + ' rows; an import only goes into an empty schema.'), { code: 'NOT_EMPTY' });
    },
    after: async (c, rows, id) => { await c.query('INSERT INTO app.imports (id, source_sha256, counts, note) VALUES ($1, $2, $3, $4)', [id, source, JSON.stringify(counts), note]); }
  });
  return { ...result, counts, sourceSha256: source };
}

// Rebuilds the full database. `finance` = the money-owned parts (from the finance store or the
// file being restored); without it the money keys are left out.
async function exportDb(client, finance = {}) {
  return R.fromRowSets(await A.readRowSets(client), finance);
}

// Compares a database file with the app schema without trusting either conversion path alone:
// per-table counts and fingerprints, every derived column recomputed from the stored JSON, and a
// full rebuild compared byte for byte.
async function verifyDb(client, db) {
  const fileSets = R.toRowSets(db);
  const dbSets = await A.readRowSets(client);
  const a = A.digest(fileSets), b = A.digest(dbSets);
  const tables = {};
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) tables[k] = { file: a[k]?.count ?? null, database: b[k]?.count ?? null, same: JSON.stringify(a[k]) === JSON.stringify(b[k]) };
  // Derived columns must match what the stored JSON says (catches a stale column in B2-1).
  const stale = [];
  for (const spec of Object.values(TABLES)) {
    for (const row of dbSets.tables[spec.table] || []) {
      const rec = JSON.parse(row.data);
      for (const [col, fn] of Object.entries(spec.cols)) {
        const want = fn(rec), have = row.cols[col];
        const same = want === null || want === undefined ? have === null || have === undefined : (typeof want === 'string' && /^\d{4}-\d\d-\d\dT/.test(want) ? Date.parse(want) === Date.parse(have) : String(want) === String(have));
        if (!same && stale.length < 20) stale.push({ table: spec.table, id: row.id, column: col, stored: have, expected: want });
      }
    }
  }
  const rebuilt = R.fromRowSets(dbSets, R.financePart(db));
  const identical = JSON.stringify(rebuilt) === JSON.stringify(db);
  return { ok: identical && !stale.length && Object.values(tables).every((t) => t.same), identical, tables, stale };
}

// Rules the application enforces today that B2-1 would like the database to enforce as
// constraints. Reports every violation in a file before anyone turns a rule into a constraint.
const OPEN = new Set(['waiting', 'ready', 'active', 'confirming', 'disputed', 'staff_review']);
function invariants(db) {
  const out = [];
  const dupes = (label, values) => {
    const seen = new Map();
    for (const [v, where] of values) { if (v === null || v === undefined || v === '') continue; if (!seen.has(v)) seen.set(v, []); seen.get(v).push(where); }
    const bad = [...seen].filter(([, w]) => w.length > 1);
    out.push({ rule: label, violations: bad.length, examples: bad.slice(0, 5).map(([v, w]) => ({ value: v, records: w.slice(0, 4) })) });
  };
  const users = db.users || [], matches = db.matches || [];
  dupes('one account per Discord id', users.map((u) => [u.discordId ? String(u.discordId) : null, u.id]));
  dupes('unique username (case-insensitive)', users.map((u) => [u.username ? String(u.username).toLowerCase() : null, u.id]));
  dupes('one account per Roblox account', users.map((u) => [u.connections?.roblox?.userId ? String(u.connections.roblox.userId) : null, u.id]));
  dupes('one session per token hash', (db.sessions || []).map((s) => [s.tokenHash || null, s.id]));
  const openByPlayer = [];
  for (const m of matches) if (OPEN.has(m.status)) for (const u of new Set([...(m.creatorPlayerIds || [m.creatorId]), ...(m.joinerPlayerIds || (m.joinerId ? [m.joinerId] : []))].filter(Boolean))) openByPlayer.push([u, m.id]);
  dupes('one unfinished match per player', openByPlayer);
  dupes('one open ticket per player', (db.supportRequests || []).filter((r) => ['open', 'escalated'].includes(String(r.status || 'open'))).map((r) => [r.userId, r.id]));
  const reports = [];
  for (const m of matches) for (const r of m.reports || []) reports.push([m.id + '|' + (r.reporterId || r.userId || ''), m.id]);
  dupes('one result report per captain per match', reports);
  const msgs = [];
  for (const r of db.supportRequests || []) for (const m of r.messages || []) msgs.push([m.discordMessageId || null, r.id]);
  dupes('one stored copy per Discord message', msgs);
  // A slot is an entry (a player in 1v1, a team in 2v2). A no-show replaced by a reserve and a
  // withdrawn entry no longer hold one (the same count late joins use).
  const cap = (t) => Number(t.maxEntrants || t.maxPlayers) || 0;
  const used = (t) => (Array.isArray(t.entrants) && t.entrants.length ? t.entrants.filter((e) => !['withdrawn', 'no_show'].includes(String(e.status))).length : (t.mode === '2v2' ? (t.teamIds || []) : (t.playerIds || [])).length);
  const overfull = (db.tournaments || []).filter((t) => cap(t) > 0 && used(t) > cap(t));
  out.push({ rule: 'tournament never over capacity', violations: overfull.length, examples: overfull.slice(0, 5).map((t) => ({ value: used(t) + ' > ' + cap(t), records: [t.id] })) });
  const twice = (db.tournaments || []).filter((t) => new Set(t.playerIds || []).size !== (t.playerIds || []).length);
  out.push({ rule: 'nobody registered twice in a tournament', violations: twice.length, examples: twice.slice(0, 5).map((t) => ({ value: 'duplicate player', records: [t.id] })) });
  return out;
}

module.exports = { assertNotProduction, assertNoFinanceData, refuseLiveFile, importDb, exportDb, verifyDb, invariants, sha256 };
