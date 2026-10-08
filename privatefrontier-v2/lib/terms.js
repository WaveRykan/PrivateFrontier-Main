// Versioned terms the player must accept before a money action (payments, gift cards, cash
// play, withdrawals). Each acceptance is kept: who, which document, which version and its
// hash, when, and the (public) address it came from. Phase F7 adds the full texts.
const crypto = require('crypto');
const { id, now } = require('./store');

const DOCS = {
  payments: { version: '2026-10-draft-1', title: 'Payment and wallet terms (draft, needs legal review)' }
};
function hashOf(doc) { return crypto.createHash('sha256').update(doc + '|' + DOCS[doc].version + '|' + DOCS[doc].title).digest('hex').slice(0, 16); }
function list(db) {
  db.finance = db.finance && typeof db.finance === 'object' ? db.finance : {};
  if (!Array.isArray(db.finance.termsAcceptances)) db.finance.termsAcceptances = [];
  return db.finance.termsAcceptances;
}
function accepted(db, user, doc) { const d = DOCS[doc]; return Boolean(d) && list(db).some((a) => a.userId === user.id && a.doc === doc && a.version === d.version); }
function accept(db, user, doc, req = null) {
  const d = DOCS[doc];
  if (!d) throw new Error('Unknown terms document: ' + doc);
  if (accepted(db, user, doc)) return d.version;
  let ip = null;
  try { const security = require('./security'); const raw = req ? security.clientIp(req) : null; ip = raw && !security.isPrivateAddress(raw) ? raw : null; } catch {}
  list(db).push({ id: id('tac'), userId: user.id, doc, version: d.version, hash: hashOf(doc), ip, at: now() });
  return d.version;
}
module.exports = { DOCS, accepted, accept, hashOf };
