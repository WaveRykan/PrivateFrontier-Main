// The finance journal (docs/financial/FINANCIAL_SYSTEM.md section 4): double-entry, append-only
// and sealed. Every real-money movement (payments in, purchased-Token backing, refunds,
// chargebacks, fees, cash escrow, prizes, withdrawals) is one journal entry whose lines add up
// to zero per currency, so money can only move from one account to another, never appear.
//
// Accounts are plain strings, for example:
//   provider:<name>:clearing      captured by the provider, not yet settled (asset)
//   provider:<name>:settled       settled at the provider (asset)
//   player:<id>:token_backing     the USD behind a player's purchased Tokens (liability, negative)
//   player:<id>:cash:available    Real Money (liability, negative), phase F5
//   expense:provider_fees, expense:chargebacks, revenue:token_spend, revenue:match_fees
// Sign convention: debit = positive, credit = negative. Assets are normally positive, liabilities
// and revenue normally negative.
//
// Entries are sealed in their own HMAC chain with a key derived from the ledger key (the
// ledger key itself is never changed). An idempotency key can be used once.
const { id, now } = require('./store');

const CURRENCIES = ['USD', 'TOKEN'];
const LIMIT = 1e12;

function journal(db) {
  db.finance = db.finance && typeof db.finance === 'object' ? db.finance : {};
  if (!Array.isArray(db.finance.journal)) db.finance.journal = [];
  return db.finance.journal;
}

function canonical(e) {
  const out = {};
  for (const k of Object.keys(e).filter((k) => k !== 'seal' && e[k] !== undefined).sort()) out[k] = e[k];
  return JSON.stringify(out);
}
function sealOf(prev, e) {
  const key = require('./security').derivedKey('journal-seal-v1');
  if (!key) return null;
  return require('crypto').createHmac('sha256', key).update('j1|' + (prev || '') + '|' + canonical(e)).digest('hex').slice(0, 32);
}

// Posts one balanced entry. Throws (nothing written) when anything is off.
function post(db, { kind, lines, idemKey = null, refs = {}, note = '', actorUserId = null }) {
  if (!kind || typeof kind !== 'string') throw new Error('Journal refused an entry without a kind.');
  if (!Array.isArray(lines) || lines.length < 2) throw new Error('Journal refused an entry with fewer than two lines.');
  const totals = {};
  const clean = lines.map((l) => {
    const amount = Number(l.amount);
    if (!l.account || typeof l.account !== 'string') throw new Error('Journal refused a line without an account.');
    if (!CURRENCIES.includes(l.currency)) throw new Error('Journal refused an unknown currency: ' + l.currency);
    if (!Number.isSafeInteger(amount) || amount === 0 || Math.abs(amount) > LIMIT) throw new Error('Journal refused an invalid amount: ' + l.amount);
    totals[l.currency] = (totals[l.currency] || 0) + amount;
    return { account: l.account, currency: l.currency, amount };
  });
  for (const [cur, sum] of Object.entries(totals)) if (sum !== 0) throw new Error('Journal refused an unbalanced entry (' + cur + ' off by ' + sum + ').');
  const list = journal(db);
  if (idemKey && list.some((e) => e.idemKey === idemKey)) {
    const err = new Error('Journal refused a duplicate operation: ' + idemKey);
    err.code = 'DUPLICATE';
    throw err;
  }
  const entry = { id: id('jnl'), kind, lines: clean, refs: { ...refs }, note: String(note || '').slice(0, 300), actorUserId, ...(idemKey ? { idemKey: String(idemKey) } : {}), createdAt: now() };
  const seal = sealOf(list.length ? list[list.length - 1].seal : '', entry);
  if (seal) entry.seal = seal;
  list.push(entry);
  return entry;
}

function balance(db, account, currency = 'USD', untilMs = Infinity) {
  let sum = 0;
  for (const e of journal(db)) {
    if (Date.parse(e.createdAt) > untilMs) continue;
    for (const l of e.lines) if (l.account === account && l.currency === currency) sum += l.amount;
  }
  return sum;
}
// Sum of every account starting with a prefix (for example 'player:' + id + ':cash:').
function balancePrefix(db, prefix, currency = 'USD') {
  let sum = 0;
  for (const e of journal(db)) for (const l of e.lines) if (l.currency === currency && l.account.startsWith(prefix)) sum += l.amount;
  return sum;
}
function balances(db, currency = 'USD') {
  const out = {};
  for (const e of journal(db)) for (const l of e.lines) if (l.currency === currency) out[l.account] = (out[l.account] || 0) + l.amount;
  return out;
}

// Integrity: seals, balance per entry and per currency, unique idempotency keys.
// First start with a permanent key on data written without one (the preview's dummy data):
// seals the journal once, exactly like the Token ledger. Never touches a journal that already
// has a seal, so an edit to real records can never be re-blessed this way.
function sealFirstTime(db) {
  const list = journal(db);
  if (!list.length || list.some((e) => e.seal) || !require('./security').hasPermanentKey()) return false;
  let prev = '';
  for (const e of list) { e.seal = sealOf(prev, e); prev = e.seal; }
  return true;
}
function verify(db) {
  const issues = [];
  const list = journal(db);
  const keyed = require('./security').hasPermanentKey();
  const seen = new Set();
  let prev = '';
  for (const e of list) {
    if (keyed) {
      if (!e.seal) issues.push({ key: 'journal_unsealed:' + e.id, severity: 'critical', text: 'Finance journal entry ' + e.id + ' was added outside TokenBlox (no seal).' });
      else if (e.seal !== sealOf(prev, e)) issues.push({ key: 'journal_tampered:' + e.id, severity: 'critical', text: 'Finance journal entry ' + e.id + ' (or one before it) was changed outside TokenBlox.' });
    }
    prev = e.seal || '';
    const totals = {};
    for (const l of e.lines || []) totals[l.currency] = (totals[l.currency] || 0) + Number(l.amount || 0);
    if (Object.values(totals).some((v) => v !== 0)) issues.push({ key: 'journal_unbalanced:' + e.id, severity: 'critical', text: 'Finance journal entry ' + e.id + ' does not balance.' });
    if (e.idemKey) { if (seen.has(e.idemKey)) issues.push({ key: 'journal_duplicate:' + e.idemKey, severity: 'critical', text: 'The operation ' + e.idemKey + ' was recorded twice.' }); seen.add(e.idemKey); }
  }
  return issues;
}

module.exports = { sealFirstTime, CURRENCIES, post, balance, balancePrefix, balances, verify, journal };
