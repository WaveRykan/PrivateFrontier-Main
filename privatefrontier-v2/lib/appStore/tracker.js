// Release B2-0 (not active in production): change tracking for the in-memory database.
//
// The site's code keeps reading and writing plain-looking objects. Wrapped in proxies, every write
// anywhere inside a record marks that record (collection + id) as changed, so a save can send only
// those rows to PostgreSQL (B2-1) instead of rewriting everything. The first write to a record in a
// transaction keeps a copy of it (pre-image), so a failed request can be undone in place.
//
// Known limits (see docs/performance/RELEASE_B2_PLAN.md, "Where change tracking can miss"):
//  - only writes made THROUGH the proxies are seen. A raw object that is added to a collection is
//    marked when it is added, but later writes through a reference kept from before it was added
//    are not seen once that change has been committed;
//  - an object shared by two records is marked for every record it was reached through, which
//    is reported as an alias (`aliases()`), because a record it was never reached through would be
//    missed;
//  - Date, Map, Set and class instances are not proxied: changing one in place is not seen;
//  - non-enumerable properties (defineProperty with enumerable: false, used for per-request
//    helpers like user._db) are never stored, so they are ignored on purpose.
// The shadow verifier (`verify`) compares a full structural diff with what was marked and reports
// anything missed; tests run every suite with it on.
const { FINANCE_OWNED_KEYS, FINANCE_OWNED_SETTINGS } = require('./layout');

const PROXY_TARGET = new WeakMap(); // proxy -> raw target

function isPlainContainer(v) { return v !== null && typeof v === 'object' && (Array.isArray(v) || Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null); }
function unwrap(v) { return (v && typeof v === 'object' && PROXY_TARGET.get(v)) || v; }
// Replaces proxies anywhere inside a value about to be stored, so the raw tree never holds proxies.
function deepUnwrap(v, seen = new Set()) {
  v = unwrap(v);
  if (!isPlainContainer(v) || seen.has(v)) return v;
  seen.add(v);
  if (Array.isArray(v)) { for (let i = 0; i < v.length; i++) { const u = deepUnwrap(v[i], seen); if (u !== v[i]) v[i] = u; } }
  else for (const k of Object.keys(v)) { const u = deepUnwrap(v[k], seen); if (u !== v[k]) v[k] = u; }
  return v;
}

function createTracker(raw) {
  const nested = new WeakMap();      // raw nested object -> { proxy, roots: Set<rootKey> }
  const dirtyRecords = new Map();     // collection -> Set<id>
  const dirtyMembership = new Set();  // collections whose list changed (insert/delete/replace/order)
  const dirtyMeta = new Set();        // root keys stored whole (settings, scalars, other lists)
  const preRecords = new Map();       // rootKey -> { target, copy }
  const preLists = new Map();         // collection -> shallow copy of the raw list
  const preMeta = new Map();          // key -> { had, copy }
  const aliasList = [];
  const arrayProxies = new Map();     // collection -> proxy of its list (same list = same proxy)

  const rootKeyOf = (collection, id) => collection + '\u0000' + id;
  const collectionOf = (rootKey) => rootKey.slice(0, rootKey.indexOf('\u0000'));

  function markRecord(rootKey) {
    if (rootKey.startsWith('meta\u0000')) { markMeta(rootKey.slice(5)); return; }
    const c = collectionOf(rootKey), id = rootKey.slice(c.length + 1);
    if (!preRecords.has(rootKey)) {
      const target = raw[c].find((r) => r.id === id);
      if (target) preRecords.set(rootKey, { target, copy: structuredClone(target) });
    }
    if (!dirtyRecords.has(c)) dirtyRecords.set(c, new Set());
    dirtyRecords.get(c).add(id);
  }
  function markMeta(key) {
    if (!preMeta.has(key)) preMeta.set(key, { had: key in raw, copy: key in raw ? structuredClone(raw[key]) : undefined });
    dirtyMeta.add(key);
  }
  function markMembership(c) {
    if (!preLists.has(c)) preLists.set(c, raw[c].slice());
    dirtyMembership.add(c);
  }

  // One proxy per raw object. `roots` are the records (or meta keys) it was reached through; a
  // write marks all of them. Reaching it through a second record is reported as an alias.
  function ensure(target, roots) {
    let e = nested.get(target);
    if (!e) {
      e = { proxy: null, roots: new Set() };
      const mark = () => { for (const r of e.roots) markRecord(r); };
      e.proxy = new Proxy(target, {
        get(t, prop, recv) {
          const v = Reflect.get(t, prop, recv);
          if (v === raw) return root; // user._db and similar per-request links to the whole database
          if (typeof prop !== 'string' || PROXY_TARGET.has(v) || !isPlainContainer(v)) return v;
          // Non-enumerable properties are per-request helpers (getters such as recentNotifications),
          // not stored data; what they return is already tracked through its own records.
          const own = Reflect.getOwnPropertyDescriptor(t, prop);
          if (own && !own.enumerable) return v;
          if (t === raw.settings && FINANCE_OWNED_SETTINGS.includes(prop)) return v; // finance-owned
          return ensure(v, e.roots);
        },
        set(t, prop, value) { mark(); return Reflect.set(t, prop, deepUnwrap(value)); },
        deleteProperty(t, prop) { mark(); return Reflect.deleteProperty(t, prop); },
        defineProperty(t, prop, desc) {
          // Non-enumerable properties are per-request helpers (user._db, getters); never stored.
          if (desc.enumerable) mark();
          if ('value' in desc) desc = { ...desc, value: deepUnwrap(desc.value) };
          return Reflect.defineProperty(t, prop, desc);
        }
      });
      PROXY_TARGET.set(e.proxy, target);
      nested.set(target, e);
    }
    for (const r of roots) if (!e.roots.has(r)) {
      if (e.roots.size) aliasList.push({ keys: Object.keys(target).slice(0, 4), records: [...e.roots, r].map((k) => k.replace('\u0000', '/')) });
      e.roots.add(r);
    }
    return e.proxy;
  }

  // Whether a top-level list holds records with ids (checked again only when the list changes).
  const kindCache = new Map();
  function isCollection(key) {
    const list = raw[key];
    if (!Array.isArray(list)) return false;
    const k = kindCache.get(key);
    if (k && k.list === list && k.length === list.length) return k.ok;
    const ok = list.every((r) => r && typeof r === 'object' && typeof r.id === 'string');
    kindCache.set(key, { list, length: list.length, ok });
    return ok;
  }

  function listProxy(c) {
    const list = raw[c];
    const cached = arrayProxies.get(c);
    if (cached && cached.list === list) return cached.proxy;
    const isIndex = (prop) => typeof prop === 'string' && /^\d+$/.test(prop);
    const proxy = new Proxy(list, {
      get(t, prop, recv) {
        const v = Reflect.get(t, prop, recv);
        if (isIndex(prop) && v && typeof v === 'object' && typeof v.id === 'string') return ensure(v, [rootKeyOf(c, v.id)]);
        return v;
      },
      set(t, prop, value) {
        markMembership(c);
        const v = deepUnwrap(value);
        if (isIndex(prop)) {
          const old = t[prop];
          if (old && typeof old.id === 'string') markRecord(rootKeyOf(c, old.id));
          if (v && typeof v === 'object' && typeof v.id === 'string') { if (!dirtyRecords.has(c)) dirtyRecords.set(c, new Set()); dirtyRecords.get(c).add(v.id); }
        }
        return Reflect.set(t, prop, v);
      },
      deleteProperty(t, prop) { markMembership(c); return Reflect.deleteProperty(t, prop); },
      defineProperty(t, prop, desc) { markMembership(c); if ('value' in desc) desc = { ...desc, value: deepUnwrap(desc.value) }; return Reflect.defineProperty(t, prop, desc); }
    });
    PROXY_TARGET.set(proxy, list);
    arrayProxies.set(c, { list, proxy });
    return proxy;
  }

  const root = new Proxy(raw, {
    get(t, prop, recv) {
      const v = Reflect.get(t, prop, recv);
      if (typeof prop !== 'string' || FINANCE_OWNED_KEYS.has(prop) || !isPlainContainer(v)) return v;
      if (isCollection(prop)) return listProxy(prop);
      return ensure(v, ['meta\u0000' + prop]);
    },
    set(t, prop, value) {
      if (typeof prop === 'string' && !FINANCE_OWNED_KEYS.has(prop)) {
        if (isCollection(prop)) markMembership(prop); else markMeta(prop);
      }
      return Reflect.set(t, prop, deepUnwrap(value));
    },
    deleteProperty(t, prop) { if (typeof prop === 'string' && !FINANCE_OWNED_KEYS.has(prop)) markMeta(prop); return Reflect.deleteProperty(t, prop); }
  });
  PROXY_TARGET.set(root, raw);

  return {
    db: root,
    raw,
    changes() {
      return { records: new Map([...dirtyRecords].map(([c, s]) => [c, new Set(s)])), membership: new Set(dirtyMembership), meta: new Set(dirtyMeta) };
    },
    // After a successful commit: forget the marks and the pre-images.
    clear() { dirtyRecords.clear(); dirtyMembership.clear(); dirtyMeta.clear(); preRecords.clear(); preLists.clear(); preMeta.clear(); },
    // After a failed request: put everything back exactly as it was at the last clear().
    rollback() {
      for (const [c, copy] of preLists) { const list = raw[c]; list.length = 0; for (const r of copy) list.push(r); }
      for (const { target, copy } of preRecords.values()) {
        for (const k of Object.keys(target)) delete target[k];
        Object.assign(target, copy);
      }
      for (const [k, { had, copy }] of preMeta) { if (had) raw[k] = copy; else delete raw[k]; }
      this.clear();
    },
    aliases: () => aliasList.slice()
  };
}

// ---- shadow verifier: what really changed vs what was marked ----
function settingsText(s) {
  if (!s || typeof s !== 'object') return JSON.stringify(s === undefined ? null : s);
  const c = { ...s };
  for (const k of FINANCE_OWNED_SETTINGS) delete c[k];
  return JSON.stringify(c);
}
// A snapshot of everything the app store owns: one JSON text per record, the id order of each
// collection, one JSON text per other key.
function snapshot(raw) {
  const snap = { lists: new Map(), meta: new Map() };
  for (const key of Object.keys(raw)) {
    if (FINANCE_OWNED_KEYS.has(key)) continue;
    const v = raw[key];
    if (Array.isArray(v) && v.every((r) => r && typeof r === 'object' && typeof r.id === 'string')) {
      snap.lists.set(key, { ids: v.map((r) => r.id), text: new Map(v.map((r) => [r.id, JSON.stringify(r)])) });
    } else snap.meta.set(key, key === 'settings' ? settingsText(v) : JSON.stringify(v === undefined ? null : v));
  }
  return snap;
}
// Returns what changed but was not marked (empty when tracking was complete).
function verify(before, after, marks) {
  const missed = [];
  const keys = new Set([...before.lists.keys(), ...before.meta.keys(), ...after.lists.keys(), ...after.meta.keys()]);
  for (const key of keys) {
    const b = before.lists.get(key), a = after.lists.get(key);
    if (b && a) {
      const sameOrder = b.ids.length === a.ids.length && b.ids.every((x, i) => x === a.ids[i]);
      if (!sameOrder && !marks.membership.has(key) && !marks.meta.has(key)) missed.push({ key, what: 'list membership or order' });
      const dirty = marks.records.get(key) || new Set();
      for (const [id, text] of a.text) {
        if (b.text.get(id) === text) continue;
        if (!dirty.has(id) && !marks.meta.has(key) && !(marks.membership.has(key) && !b.text.has(id))) missed.push({ key, id, what: b.text.has(id) ? 'record changed' : 'record added', field: firstDifference(b.text.get(id), text) });
      }
      continue;
    }
    const bt = b ? JSON.stringify(b.ids) : before.meta.get(key), at = a ? JSON.stringify(a.ids) : after.meta.get(key);
    if (bt !== at && !marks.meta.has(key) && !marks.membership.has(key)) missed.push({ key, what: 'value changed' });
  }
  return missed;
}
function firstDifference(aText, bText) {
  if (!aText) return null;
  const a = JSON.parse(aText), b = JSON.parse(bText);
  const walk = (x, y, path) => {
    if (JSON.stringify(x) === JSON.stringify(y)) return null;
    if (!x || !y || typeof x !== 'object' || typeof y !== 'object') return path || '(value)';
    for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) { const d = walk(x[k], y[k], path ? path + '.' + k : k); if (d) return d; }
    return path || '(value)';
  };
  return walk(a, b, '');
}

module.exports = { createTracker, unwrap, deepUnwrap, snapshot, verify };
