// Runs on its own thread (worker_threads) and talks to PostgreSQL with the `pg` driver. The
// main thread waits for each answer (lib/financeStore/index.js), so a money change is only
// acknowledged after PostgreSQL committed it.
const { parentPort, workerData } = require('worker_threads');
const { Client } = require('pg');
const { MIGRATIONS } = require('./schema');

let client = null, backendPid = null;
async function connect() {
  if (client) return client;
  const c = new Client({ connectionString: workerData.url, statement_timeout: 15000, query_timeout: 20000, connectionTimeoutMillis: 10000, keepAlive: true, application_name: 'tokenblox-finance' });
  c.on('error', () => { if (client === c) { client = null; backendPid = null; } });
  await c.connect();
  backendPid = (await c.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
  client = c;
  return client;
}
// The server process (backend) behind this connection. If a commit's answer never arrives, the
// main thread ends that backend and then asks a new connection whether the commit happened.
async function pid() { await connect(); return { pid: backendPid }; }

async function migrate() {
  const c = await connect();
  // Lock first: two servers starting together must not both create the tables.
  await c.query('SELECT pg_advisory_lock(727001)');
  try {
    await c.query('CREATE TABLE IF NOT EXISTS fin_migrations (version int PRIMARY KEY, name text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())');
    const done = new Set((await c.query('SELECT version FROM fin_migrations')).rows.map((r) => r.version));
    for (const m of MIGRATIONS) {
      if (done.has(m.version)) continue;
      await c.query('BEGIN');
      try { await c.query(m.sql); await c.query('INSERT INTO fin_migrations (version, name) VALUES ($1, $2)', [m.version, m.name]); await c.query('COMMIT'); }
      catch (e) { await c.query('ROLLBACK'); throw e; }
    }
  } finally { await c.query('SELECT pg_advisory_unlock(727001)'); }
  return { versions: MIGRATIONS.map((m) => m.version) };
}

async function head() {
  const c = await connect();
  const rows = (await c.query('SELECT chain, last_id, last_seal, count FROM fin_chain_heads')).rows;
  return Object.fromEntries(rows.map((r) => [r.chain, { lastId: r.last_id, lastSeal: r.last_seal, count: Number(r.count) }]));
}

// One SERIALIZABLE transaction for everything the request changed. Retries on a serialization
// conflict; any constraint violation rolls the whole thing back.
async function commit(delta) {
  const c = await connect();
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      await c.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
      const heads = Object.fromEntries((await c.query('SELECT chain, last_id, last_seal, count FROM fin_chain_heads FOR UPDATE')).rows.map((r) => [r.chain, r]));
      for (const [chain, list, table] of [['ledger', delta.ledger, 'fin_ledger'], ['journal', delta.journal, 'fin_journal']]) {
        if (!list.length) continue;
        const h = heads[chain];
        // The first new entry must continue exactly where the database's chain ends: anything
        // else means another server wrote in between (or the file is behind), so nothing is written.
        if (Number(h.count) !== list[0].seq) throw Object.assign(new Error(chain + ' position mismatch: database has ' + h.count + ' entries, this server expected ' + list[0].seq), { code: 'FORK' });
        if ((h.last_id || null) !== (list[0].prevId || null)) throw Object.assign(new Error(chain + ' chain mismatch after ' + h.last_id), { code: 'FORK' });
        for (const e of list) {
          if (table === 'fin_ledger') {
            const r = e.raw;
            await c.query('INSERT INTO fin_ledger (seq, id, user_id, amount, type, pool, currency, match_id, group_id, funding_ref, return_of, idem_key, actor_user_id, seal, created_at, raw, raw_text) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)',
              [e.seq, r.id, r.userId || null, r.amountCents, r.type, r.pool || 'promo', r.currency || 'TOKEN', r.matchId || null, r.groupId || null, r.fundingRef || null, r.returnOf || null, r.idemKey || null, r.actorUserId || null, r.seal || null, r.createdAt, r, JSON.stringify(r)]);
          } else {
            const r = e.raw;
            await c.query('INSERT INTO fin_journal (seq, id, kind, idem_key, seal, created_at, raw, raw_text) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)', [e.seq, r.id, r.kind, r.idemKey || null, r.seal || null, r.createdAt, r, JSON.stringify(r)]);
            for (const [i, l] of r.lines.entries()) await c.query('INSERT INTO fin_journal_lines (entry_id, line_no, account, currency, amount) VALUES ($1,$2,$3,$4,$5)', [r.id, i, l.account, l.currency, l.amount]);
          }
        }
        const last = list[list.length - 1];
        await c.query('UPDATE fin_chain_heads SET last_id = $2, last_seal = $3, count = $4, updated_at = now() WHERE chain = $1', [chain, last.raw.id, last.raw.seal || null, last.seq + 1]);
      }
      for (const rec of delta.records) {
        await c.query('INSERT INTO fin_records (kind, id, data) VALUES ($1,$2,$3) ON CONFLICT (kind, id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()', [rec.kind, rec.id, rec.data]);
      }
      for (const red of delta.redemptions) {
        await c.query('INSERT INTO fin_giftcard_redemptions (card_id, user_id, transaction_id, redeemed_at) VALUES ($1,$2,$3,$4)', [red.cardId, red.userId, red.transactionId || null, red.redeemedAt || null]);
      }
      if (delta.importNote) await c.query('INSERT INTO fin_imports (source, ledger_count, journal_count, note) VALUES ($1,$2,$3,$4)', ['json', delta.ledger.length, delta.journal.length, delta.importNote]);
      // Written in the same transaction: its presence later proves the commit happened.
      if (delta.commitId) await c.query('INSERT INTO fin_commits (id) VALUES ($1)', [delta.commitId]);
      await c.query('COMMIT');
      // Tests only: the answer is late after a real commit (the 'committed but no answer' case).
      if (workerData.testDelayAfterCommitMs) await new Promise((r) => setTimeout(r, workerData.testDelayAfterCommitMs));
      return { ok: true, attempts: attempt + 1 };
    } catch (e) {
      try { await c.query('ROLLBACK'); } catch {}
      if (e.code === '40001' || e.code === '40P01') continue; // serialization conflict or deadlock: try again
      return { error: e.message, code: e.code || null, constraint: e.constraint || null };
    }
  }
  return { error: 'Too many conflicting writes; try again.', code: '40001' };
}

// Whether a commit whose answer was lost happened. The old backend is ended first and must be
// gone: only then is its transaction final (committed or rolled back), so the answer is certain.
async function outcome(commitId, oldPid) {
  const c = await connect();
  if (oldPid && Number(oldPid) !== Number(backendPid)) {
    await c.query('SELECT pg_terminate_backend($1)', [oldPid]);
    const until = Date.now() + 10000;
    while ((await c.query('SELECT 1 FROM pg_stat_activity WHERE pid = $1', [oldPid])).rows.length) {
      if (Date.now() > until) return { error: 'the earlier finance connection is still open' };
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  return { committed: (await c.query('SELECT 1 FROM fin_commits WHERE id = $1', [commitId])).rows.length > 0 };
}

// Everything after a position (crash recovery: the database is ahead of the JSON file).
async function since(ledgerFrom, journalFrom) {
  const c = await connect();
  const ledger = (await c.query('SELECT raw_text FROM fin_ledger WHERE seq >= $1 ORDER BY seq', [ledgerFrom])).rows.map((r) => JSON.parse(r.raw_text));
  const journal = (await c.query('SELECT raw_text FROM fin_journal WHERE seq >= $1 ORDER BY seq', [journalFrom])).rows.map((r) => JSON.parse(r.raw_text));
  const records = (await c.query('SELECT kind, id, data FROM fin_records')).rows;
  const redemptions = (await c.query('SELECT card_id, user_id FROM fin_giftcard_redemptions')).rows;
  return { ledger, journal, records, redemptions };
}

async function balances() {
  const c = await connect();
  const pools = (await c.query('SELECT user_id, pool, amount FROM fin_pool_balances')).rows.map((r) => ({ userId: r.user_id, pool: r.pool, amount: Number(r.amount) }));
  const accounts = (await c.query('SELECT account, currency, amount FROM fin_account_balances')).rows.map((r) => ({ account: r.account, currency: r.currency, amount: Number(r.amount) }));
  return { pools, accounts };
}

// Test-only helper (the tests use it to prove the database refuses edits).
async function raw(sql, params) {
  if (!workerData.allowRaw) return { error: 'raw SQL is disabled' };
  const c = await connect();
  try { const r = await c.query(sql, params || []); return { rows: r.rows }; } catch (e) { return { error: e.message, code: e.code }; }
}

const OPS = { migrate, head, commit, since, balances, raw, pid, outcome };
// One operation at a time on the one connection: a late operation (whose caller already gave up)
// finishes before the next one starts, so two transactions never mix.
let queue = Promise.resolve();
parentPort.on('message', ({ op, args, flag, port }) => {
  queue = queue.then(async () => {
    let out;
    try { out = await OPS[op](...(args || [])); } catch (e) { out = { error: e.message, code: e.code || null }; }
    try { port.postMessage(out); } catch {}
    Atomics.store(flag, 0, 1);
    Atomics.notify(flag, 0);
  });
});
