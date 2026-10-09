// Release B2-0 (not active): converts the in-memory database to PostgreSQL rows and back.
// The round trip is exact: JSON.stringify(fromRowSets(toRowSets(db), db)) === JSON.stringify(db)
// (tests: scripts/appstore-smoke.js). Money data is never converted here; it is taken from the
// finance side (the finance store, or the JSON file being restored) when a full file is rebuilt.
const { FINANCE_OWNED_KEYS, FINANCE_OWNED_SETTINGS, CHILD_MARK, FINANCE_MARK, TABLES, CHILD_COLS } = require('./layout');

const MARK_TEXT = ['"' + CHILD_MARK + '"', '"' + FINANCE_MARK + '"'];
function refuseMarkers(text, where) {
  for (const m of MARK_TEXT) if (text.includes(m)) throw Object.assign(new Error('The data already contains the reserved key ' + m + ' (' + where + '); refusing to convert it.'), { code: 'RESERVED_KEY' });
  return text;
}

// A collection can become a row table when every entry is an object with its own unique id.
function rowable(list) {
  if (!Array.isArray(list)) return false;
  const seen = new Set();
  for (const r of list) {
    if (!r || typeof r !== 'object' || Array.isArray(r) || typeof r.id !== 'string' || !r.id || seen.has(r.id)) return false;
    seen.add(r.id);
  }
  return true;
}
function kindOf(key, value) {
  if (FINANCE_OWNED_KEYS.has(key)) return 'finance';
  if (key === 'settings') return 'settings';
  if (TABLES[key] && rowable(value)) return 'table';
  if (rowable(value)) return 'records'; // empty lists too, so their kind never changes later
  return 'meta'; // scalars, and lists that cannot be addressed by id (kept whole)
}

// The rows for one record of a table collection (parent row, child rows, derived join rows).
function rowsForRecord(collection, record, ord) {
  const spec = TABLES[collection];
  const cols = {};
  for (const [col, fn] of Object.entries(spec.cols)) cols[col] = fn(record);
  let parent = record;
  const children = {};
  for (const [field, table] of Object.entries(spec.children || {})) {
    if (!Array.isArray(record[field])) continue;
    if (parent === record) parent = { ...record }; // same key order; only the child list is swapped
    parent[field] = { [CHILD_MARK]: field };
    const colFns = CHILD_COLS[table] || {};
    children[table] = record[field].map((item, seq) => {
      const c = {};
      for (const [col, fn] of Object.entries(colFns)) c[col] = item && typeof item === 'object' ? fn(item) : null;
      return { parent_id: record.id, seq, cols: c, data: refuseMarkers(JSON.stringify(item === undefined ? null : item), collection + '/' + record.id + '/' + field) };
    });
  }
  const derived = {};
  for (const [table, fn] of Object.entries(spec.derived || {})) derived[table] = fn(record).map((d) => ({ parent_id: record.id, ...d }));
  // The parent's own fields are checked for reserved keys (its child lists were checked above;
  // the placeholders put in place of them are ours).
  const parentFields = parent === record ? record : Object.fromEntries(Object.entries(parent).filter(([, v]) => !(v && typeof v === 'object' && v[CHILD_MARK])));
  const check = JSON.stringify(parentFields);
  refuseMarkers(check, collection + '/' + record.id);
  return { row: { id: record.id, ord, cols, data: parent === record ? check : JSON.stringify(parent) }, children, derived };
}

function settingsData(settings) {
  const copy = { ...(settings || {}) };
  for (const k of FINANCE_OWNED_SETTINGS) if (k in copy) copy[k] = { [FINANCE_MARK]: k };
  return copy;
}

// The whole database as row sets (used by the importer and the round-trip tests).
function toRowSets(db) {
  const sets = { collections: [], tables: {}, children: {}, derived: {}, records: [], meta: [] };
  for (const spec of Object.values(TABLES)) {
    sets.tables[spec.table] = [];
    for (const t of Object.keys(spec.children || {}).map((f) => spec.children[f])) sets.children[t] = [];
    for (const t of Object.keys(spec.derived || {})) sets.derived[t] = [];
  }
  Object.keys(db).forEach((key, ord) => {
    const value = db[key];
    const kind = kindOf(key, value);
    sets.collections.push({ key, ord, kind });
    if (kind === 'finance') return;
    if (kind === 'settings') { sets.meta.push({ key, data: refuseMarkersSettings(value) }); return; }
    if (kind === 'meta') { sets.meta.push({ key, data: refuseMarkers(JSON.stringify(value === undefined ? null : value), key) }); return; }
    if (kind === 'records') { value.forEach((r, i) => sets.records.push({ collection: key, id: r.id, ord: i, data: refuseMarkers(JSON.stringify(r), key + '/' + r.id) })); return; }
    const spec = TABLES[key];
    value.forEach((r, i) => {
      const out = rowsForRecord(key, r, i);
      sets.tables[spec.table].push(out.row);
      for (const [t, rows] of Object.entries(out.children)) sets.children[t].push(...rows);
      for (const [t, rows] of Object.entries(out.derived)) sets.derived[t].push(...rows);
    });
  });
  return sets;
}
function refuseMarkersSettings(settings) {
  const plain = { ...(settings || {}) };
  for (const k of FINANCE_OWNED_SETTINGS) delete plain[k];
  refuseMarkers(JSON.stringify(plain), 'settings');
  return JSON.stringify(settingsData(settings));
}

// Rebuilds the database. `finance` supplies the money-owned parts (ledger, finance, giftCards,
// settings.finance, settings.countries); keys it lacks are left out.
function fromRowSets(sets, finance = {}) {
  const childByParent = {};
  for (const [t, rows] of Object.entries(sets.children || {})) {
    const m = new Map();
    for (const r of rows.slice().sort((a, b) => a.seq - b.seq)) { if (!m.has(r.parent_id)) m.set(r.parent_id, []); m.get(r.parent_id).push(JSON.parse(r.data)); }
    childByParent[t] = m;
  }
  const byOrd = (a, b) => a.ord - b.ord;
  const db = {};
  for (const c of sets.collections.slice().sort(byOrd)) {
    if (c.kind === 'finance') { if (finance && c.key in finance) db[c.key] = finance[c.key]; continue; }
    if (c.kind === 'settings' || c.kind === 'meta') {
      const m = sets.meta.find((x) => x.key === c.key);
      const value = m ? JSON.parse(m.data) : null;
      if (c.kind === 'settings' && value && typeof value === 'object') {
        for (const k of Object.keys(value)) if (value[k] && typeof value[k] === 'object' && value[k][FINANCE_MARK]) {
          if (finance?.settings && k in finance.settings) value[k] = finance.settings[k]; else delete value[k];
        }
      }
      db[c.key] = value;
      continue;
    }
    if (c.kind === 'records') { db[c.key] = sets.records.filter((r) => r.collection === c.key).sort(byOrd).map((r) => JSON.parse(r.data)); continue; }
    const spec = TABLES[c.key];
    db[c.key] = (sets.tables[spec.table] || []).slice().sort(byOrd).map((row) => {
      const rec = JSON.parse(row.data);
      for (const [field, table] of Object.entries(spec.children || {})) {
        const v = rec[field];
        if (v && typeof v === 'object' && !Array.isArray(v) && v[CHILD_MARK] === field) rec[field] = childByParent[table]?.get(row.id) || [];
      }
      return rec;
    });
  }
  return db;
}

// The money-owned parts of a database, as `fromRowSets` expects them.
function financePart(db) {
  const out = {};
  for (const k of FINANCE_OWNED_KEYS) if (db && k in db) out[k] = db[k];
  if (db?.settings) { out.settings = {}; for (const k of FINANCE_OWNED_SETTINGS) if (k in db.settings) out.settings[k] = db.settings[k]; }
  return out;
}

module.exports = { toRowSets, fromRowSets, financePart, rowsForRecord, rowable, kindOf, settingsData };
