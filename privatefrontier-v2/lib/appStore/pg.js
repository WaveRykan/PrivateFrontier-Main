// Release B2-0 (not active): PostgreSQL access for the app store. Asynchronous helpers used by the
// migration tools and tests; the running site does not load this file yet. Callers pass a
// connected `pg` client. Money tables (`fin_*`) are never read or written here.
const crypto = require('crypto');
const { MIGRATIONS, fingerprint } = require('./schema');
const { TABLES, CHILD_COLS, DERIVED_COLS } = require('./layout');

// One lock for every app-store write transaction, so two writers can never interleave.
const LOCK_KEY = 726254010101;
const TABLE_COLS = Object.fromEntries(Object.values(TABLES).map((s) => [s.table, Object.keys(s.cols)]));
const CHILD_TABLES = Object.keys(CHILD_COLS);
const DERIVED_TABLES = Object.keys(DERIVED_COLS);
const ident = (name) => { if (!/^[a-z_]+$/.test(name)) throw new Error('bad identifier ' + name); return name; };

async function migrate(client) {
  await client.query('CREATE SCHEMA IF NOT EXISTS app');
  await client.query('CREATE TABLE IF NOT EXISTS app.schema_migrations (version integer PRIMARY KEY, name text NOT NULL, fingerprint text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())');
  await client.query('BEGIN');
  try {
    await client.query('SELECT pg_advisory_xact_lock($1)', [LOCK_KEY]);
    const applied = new Map((await client.query('SELECT version, fingerprint FROM app.schema_migrations')).rows.map((r) => [r.version, r.fingerprint]));
    const ran = [];
    for (const m of MIGRATIONS) {
      const fp = fingerprint(m.sql);
      if (applied.has(m.version)) {
        if (applied.get(m.version) !== fp) throw Object.assign(new Error('App store migration ' + m.version + ' was changed after it was applied; add a new migration instead.'), { code: 'MIGRATION_CHANGED' });
        continue;
      }
      await client.query(m.sql);
      await client.query('INSERT INTO app.schema_migrations (version, name, fingerprint) VALUES ($1, $2, $3)', [m.version, m.name, fp]);
      ran.push(m.version);
    }
    await client.query('COMMIT');
    return ran;
  } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; }
}

async function insertBatches(client, table, columns, rows, values, conflict = '') {
  if (!rows.length) return 0;
  const per = Math.max(1, Math.floor(60000 / columns.length));
  for (let i = 0; i < rows.length; i += per) {
    const part = rows.slice(i, i + per), params = [], tuples = [];
    for (const r of part) {
      const v = values(r);
      tuples.push('(' + v.map((x, j) => { params.push(x); return '$' + params.length + (columns[j] === 'data' ? '::json' : ''); }).join(',') + ')');
    }
    await client.query('INSERT INTO app.' + ident(table) + ' (' + columns.map(ident).join(',') + ') VALUES ' + tuples.join(',') + conflict, params);
  }
  return rows.length;
}

// Applies one change set in the current transaction. Returns the number of rows written.
async function apply(client, cs) {
  let n = 0;
  if (cs.collections) {
    await client.query('DELETE FROM app.collections');
    n += await insertBatches(client, 'collections', ['key', 'ord', 'kind'], cs.collections, (c) => [c.key, c.ord, c.kind]);
  }
  if (cs.meta?.delete?.length) await client.query('DELETE FROM app.meta WHERE key = ANY($1::text[])', [cs.meta.delete]);
  n += await insertBatches(client, 'meta', ['key', 'data'], cs.meta?.upsert || [], (m) => [m.key, m.data], ' ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data, version = app.meta.version + 1, updated_at = now()');
  for (const d of cs.records?.delete || []) await client.query('DELETE FROM app.records WHERE collection = $1 AND id = $2', [d.collection, d.id]);
  n += await insertBatches(client, 'records', ['collection', 'id', 'ord', 'data'], cs.records?.upsert || [], (r) => [r.collection, r.id, r.ord, r.data], ' ON CONFLICT (collection, id) DO UPDATE SET ord = EXCLUDED.ord, data = EXCLUDED.data, version = app.records.version + 1, updated_at = now()');
  for (const [table, change] of Object.entries(cs.tables || {})) {
    const cols = TABLE_COLS[table];
    if (!cols) throw new Error('unknown app table ' + table);
    if (change.delete?.length) await client.query('DELETE FROM app.' + ident(table) + ' WHERE id = ANY($1::text[])', [change.delete]);
    const columns = ['id', 'ord', ...cols, 'data'];
    const set = ['ord', ...cols, 'data'].map((c) => ident(c) + ' = EXCLUDED.' + ident(c)).join(', ');
    n += await insertBatches(client, table, columns, change.upsert || [], (r) => [r.id, r.ord, ...cols.map((c) => (r.cols[c] === undefined ? null : r.cols[c])), r.data], ' ON CONFLICT (id) DO UPDATE SET ' + set + ', version = app.' + ident(table) + '.version + 1, updated_at = now()');
  }
  // Child and join rows of the listed parents are replaced as a whole.
  for (const [table, change] of Object.entries(cs.children || {})) {
    if (!CHILD_TABLES.includes(table)) throw new Error('unknown child table ' + table);
    if (change.parents?.length) await client.query('DELETE FROM app.' + ident(table) + ' WHERE parent_id = ANY($1::text[])', [change.parents]);
    const cols = Object.keys(CHILD_COLS[table]);
    n += await insertBatches(client, table, ['parent_id', 'seq', ...cols, 'data'], change.rows || [], (r) => [r.parent_id, r.seq, ...cols.map((c) => r.cols?.[c] ?? null), r.data]);
  }
  for (const [table, change] of Object.entries(cs.derived || {})) {
    if (!DERIVED_TABLES.includes(table)) throw new Error('unknown join table ' + table);
    if (change.parents?.length) await client.query('DELETE FROM app.' + ident(table) + ' WHERE parent_id = ANY($1::text[])', [change.parents]);
    const cols = DERIVED_COLS[table];
    n += await insertBatches(client, table, ['parent_id', ...cols], change.rows || [], (r) => [r.parent_id, ...cols.map((c) => r[c])]);
  }
  return n;
}

// Commits a change set in ONE transaction with its receipt. Nothing is kept if any part fails.
// `before(client)` runs inside the transaction after the lock (the importer checks emptiness);
// `after(client, rows, commitId)` runs after the receipt, still inside the transaction.
async function commit(client, cs, { kind = 'change', commitId = crypto.randomUUID(), before = null, after = null } = {}) {
  await client.query('BEGIN');
  try {
    await client.query('SELECT pg_advisory_xact_lock($1)', [LOCK_KEY]);
    if (before) await before(client);
    const rows = await apply(client, cs);
    await client.query('INSERT INTO app.commits (id, kind, row_count) VALUES ($1, $2, $3)', [commitId, kind, rows]);
    if (after) await after(client, rows, commitId);
    await client.query('COMMIT');
    return { commitId, rows };
  } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; }
}
async function committed(client, commitId) {
  return (await client.query('SELECT 1 FROM app.commits WHERE id = $1', [commitId])).rowCount === 1;
}

// A whole database (row sets from rows.toRowSets) as one change set.
function fullChangeSet(sets) {
  const parentsOf = (table) => {
    for (const s of Object.values(TABLES)) {
      if (Object.values(s.children || {}).includes(table) || Object.keys(s.derived || {}).includes(table)) return sets.tables[s.table].map((r) => r.id);
    }
    return [];
  };
  return {
    collections: sets.collections,
    meta: { upsert: sets.meta },
    records: { upsert: sets.records },
    tables: Object.fromEntries(Object.entries(sets.tables).map(([t, rows]) => [t, { upsert: rows }])),
    children: Object.fromEntries(Object.entries(sets.children).map(([t, rows]) => [t, { parents: parentsOf(t), rows }])),
    derived: Object.fromEntries(Object.entries(sets.derived).map(([t, rows]) => [t, { parents: parentsOf(t), rows }]))
  };
}

// Everything in the app schema, in the same shape as rows.toRowSets (exact JSON text).
async function readRowSets(client) {
  const q = async (sql) => (await client.query(sql)).rows;
  const sets = { collections: [], tables: {}, children: {}, derived: {}, records: [], meta: [] };
  sets.collections = (await q('SELECT key, ord, kind FROM app.collections ORDER BY ord')).map((r) => ({ key: r.key, ord: Number(r.ord), kind: r.kind }));
  sets.meta = (await q('SELECT key, data::text AS data FROM app.meta ORDER BY key')).map((r) => ({ key: r.key, data: r.data }));
  sets.records = (await q('SELECT collection, id, ord, data::text AS data FROM app.records ORDER BY collection, ord')).map((r) => ({ collection: r.collection, id: r.id, ord: Number(r.ord), data: r.data }));
  for (const [table, cols] of Object.entries(TABLE_COLS)) {
    sets.tables[table] = (await q('SELECT id, ord, ' + cols.map(ident).join(', ') + ', data::text AS data FROM app.' + ident(table) + ' ORDER BY ord')).map((r) => ({ id: r.id, ord: Number(r.ord), cols: Object.fromEntries(cols.map((c) => [c, r[c] instanceof Date ? r[c].toISOString() : r[c]])), data: r.data }));
  }
  for (const table of CHILD_TABLES) {
    const cols = Object.keys(CHILD_COLS[table]);
    sets.children[table] = (await q('SELECT parent_id, seq' + cols.map((c) => ', ' + ident(c)).join('') + ', data::text AS data FROM app.' + ident(table) + ' ORDER BY parent_id, seq')).map((r) => ({ parent_id: r.parent_id, seq: r.seq, cols: Object.fromEntries(cols.map((c) => [c, r[c] instanceof Date ? r[c].toISOString() : r[c]])), data: r.data }));
  }
  for (const [table, cols] of Object.entries(DERIVED_COLS)) {
    sets.derived[table] = (await q('SELECT parent_id, ' + cols.map(ident).join(', ') + ' FROM app.' + ident(table) + ' ORDER BY parent_id, user_id')).map((r) => ({ parent_id: r.parent_id, ...Object.fromEntries(cols.map((c) => [c, r[c]])) }));
  }
  return sets;
}

// Counts and a fingerprint per table, computed the same way for a file and for the database, so
// the two can be compared without trusting either side's code path for the other.
function digest(sets) {
  const h = (lines) => crypto.createHash('sha256').update(lines.sort().join('\n')).digest('hex');
  const out = {};
  out.collections = { count: sets.collections.length, sha256: h(sets.collections.map((c) => c.key + '\t' + c.ord + '\t' + c.kind)) };
  out.meta = { count: sets.meta.length, sha256: h(sets.meta.map((m) => m.key + '\t' + m.data)) };
  out.records = { count: sets.records.length, sha256: h(sets.records.map((r) => r.collection + '\t' + r.id + '\t' + r.ord + '\t' + r.data)) };
  for (const [t, rows] of Object.entries(sets.tables)) out[t] = { count: rows.length, sha256: h(rows.map((r) => r.id + '\t' + r.ord + '\t' + r.data)) };
  for (const [t, rows] of Object.entries(sets.children)) out[t] = { count: rows.length, sha256: h(rows.map((r) => r.parent_id + '\t' + r.seq + '\t' + r.data)) };
  for (const [t, rows] of Object.entries(sets.derived)) out[t] = { count: rows.length, sha256: h(rows.map((r) => r.parent_id + '\t' + DERIVED_COLS[t].map((c) => r[c]).join('\t'))) };
  return out;
}

async function rowCount(client) {
  let n = 0;
  for (const t of ['collections', 'meta', 'records', ...Object.keys(TABLE_COLS), ...CHILD_TABLES, ...DERIVED_TABLES]) n += Number((await client.query('SELECT count(*)::bigint AS n FROM app.' + ident(t))).rows[0].n);
  return n;
}

module.exports = { LOCK_KEY, migrate, apply, commit, committed, fullChangeSet, readRowSets, digest, rowCount };
