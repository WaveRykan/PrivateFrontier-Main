// PostgreSQL schema for the finance records (docs/financial/FINANCIAL_SYSTEM.md section 4).
// Migrations are applied in order, once each, inside a transaction, and recorded in
// fin_migrations. Never edit a migration that has shipped: add a new one.
//
// What the database itself guarantees (even if the application had a bug):
//   - ledger and journal rows can never be updated or deleted (triggers);
//   - ids, idempotency keys, provider events, provider transactions, withdrawal request keys
//     and gift card redemptions are unique;
//   - every journal entry balances per currency (checked at commit);
//   - purchased (funded) Token pools never go below zero, and Real Money owed to a player,
//     match escrow and payouts in flight never flip sign;
//   - one chain head row serialises writers, so the sealed chain can never fork;
//   - (v2) reserves, unearned revenue, taxes and gift card value never flip sign, and one sale
//     per request key.
const MIGRATIONS = [
  {
    version: 1,
    name: 'finance core',
    sql: `
CREATE TABLE fin_chain_heads (
  chain text PRIMARY KEY,
  last_id text,
  last_seal text,
  count bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO fin_chain_heads (chain) VALUES ('ledger'), ('journal');

CREATE TABLE fin_ledger (
  seq bigint PRIMARY KEY,
  id text NOT NULL UNIQUE,
  user_id text,
  amount bigint NOT NULL,
  type text NOT NULL,
  pool text NOT NULL CHECK (pool IN ('promo', 'funded_pending', 'funded')),
  currency text NOT NULL DEFAULT 'TOKEN',
  match_id text,
  group_id text,
  funding_ref text,
  return_of text,
  idem_key text UNIQUE,
  actor_user_id text,
  seal text,
  created_at timestamptz NOT NULL,
  raw jsonb NOT NULL,
  raw_text text NOT NULL, -- the entry exactly as sealed (jsonb reorders keys, which would break seals)
  CHECK (pool = 'promo' OR amount <= 0 OR funding_ref IS NOT NULL OR return_of IS NOT NULL)
);
CREATE INDEX fin_ledger_user ON fin_ledger (user_id);

CREATE TABLE fin_pool_balances (
  user_id text NOT NULL,
  pool text NOT NULL,
  amount bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, pool),
  CHECK (pool = 'promo' OR amount >= 0)
);

CREATE TABLE fin_journal (
  seq bigint PRIMARY KEY,
  id text NOT NULL UNIQUE,
  kind text NOT NULL,
  idem_key text UNIQUE,
  seal text,
  created_at timestamptz NOT NULL,
  raw jsonb NOT NULL,
  raw_text text NOT NULL
);
CREATE TABLE fin_journal_lines (
  entry_id text NOT NULL REFERENCES fin_journal (id),
  line_no int NOT NULL,
  account text NOT NULL,
  currency text NOT NULL CHECK (currency IN ('USD', 'TOKEN')),
  amount bigint NOT NULL CHECK (amount <> 0),
  PRIMARY KEY (entry_id, line_no)
);
CREATE INDEX fin_journal_lines_account ON fin_journal_lines (account);

CREATE TABLE fin_account_balances (
  account text NOT NULL,
  currency text NOT NULL,
  amount bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (account, currency),
  -- Liabilities are negative; they may reach zero but never flip to the other side.
  CHECK (NOT (account LIKE 'player:%:cash:%' AND amount > 0)),
  CHECK (NOT (account LIKE 'match:%:escrow' AND amount > 0)),
  CHECK (NOT (account = 'payout:in_flight' AND amount > 0)),
  CHECK (NOT (account LIKE 'player:%:token_backing' AND amount > 0))
);

-- Records with a life cycle (orders, withdrawals, holds, ...): the latest version of each,
-- with the fields that must be unique pulled out so the database enforces them.
CREATE TABLE fin_records (
  kind text NOT NULL,
  id text NOT NULL,
  data jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, id)
);
CREATE UNIQUE INDEX fin_orders_txn ON fin_records ((data->>'provider'), (data->>'providerTxnId')) WHERE kind = 'orders' AND data->>'providerTxnId' IS NOT NULL;
CREATE UNIQUE INDEX fin_payment_events_unique ON fin_records ((data->>'provider'), (data->>'eventId')) WHERE kind = 'paymentEvents';
CREATE UNIQUE INDEX fin_withdrawal_request ON fin_records ((data->>'userId'), (data->>'requestKey')) WHERE kind = 'withdrawals' AND data->>'requestKey' IS NOT NULL;

CREATE TABLE fin_giftcard_redemptions (
  card_id text NOT NULL,
  user_id text NOT NULL,
  transaction_id text,
  redeemed_at timestamptz,
  PRIMARY KEY (card_id, user_id)
);

CREATE TABLE fin_imports (
  id bigserial PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  source text NOT NULL,
  ledger_count bigint NOT NULL,
  journal_count bigint NOT NULL,
  note text
);

-- Immutable history.
CREATE FUNCTION fin_forbid_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'finance history is append-only (% on %)', TG_OP, TG_TABLE_NAME; END $$;
CREATE TRIGGER fin_ledger_immutable BEFORE UPDATE OR DELETE ON fin_ledger FOR EACH ROW EXECUTE FUNCTION fin_forbid_change();
CREATE TRIGGER fin_journal_immutable BEFORE UPDATE OR DELETE ON fin_journal FOR EACH ROW EXECUTE FUNCTION fin_forbid_change();
CREATE TRIGGER fin_journal_lines_immutable BEFORE UPDATE OR DELETE ON fin_journal_lines FOR EACH ROW EXECUTE FUNCTION fin_forbid_change();
CREATE TRIGGER fin_redemptions_immutable BEFORE UPDATE OR DELETE ON fin_giftcard_redemptions FOR EACH ROW EXECUTE FUNCTION fin_forbid_change();

-- Pool balances follow the ledger inside the same transaction (the CHECK above applies).
-- UPDATE first: an INSERT ... ON CONFLICT would test the CHECK on the proposed row (the movement
-- alone) instead of the new balance. The chain head row lock means no two writers race here.
CREATE FUNCTION fin_ledger_balance() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.user_id IS NOT NULL THEN
    UPDATE fin_pool_balances SET amount = amount + NEW.amount WHERE user_id = NEW.user_id AND pool = NEW.pool;
    IF NOT FOUND THEN INSERT INTO fin_pool_balances (user_id, pool, amount) VALUES (NEW.user_id, NEW.pool, NEW.amount); END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER fin_ledger_balance AFTER INSERT ON fin_ledger FOR EACH ROW EXECUTE FUNCTION fin_ledger_balance();

-- Account balances follow the journal lines.
CREATE FUNCTION fin_line_balance() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE fin_account_balances SET amount = amount + NEW.amount WHERE account = NEW.account AND currency = NEW.currency;
  IF NOT FOUND THEN INSERT INTO fin_account_balances (account, currency, amount) VALUES (NEW.account, NEW.currency, NEW.amount); END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER fin_line_balance AFTER INSERT ON fin_journal_lines FOR EACH ROW EXECUTE FUNCTION fin_line_balance();

-- Every journal entry must balance per currency; checked when the transaction commits.
CREATE FUNCTION fin_entry_balanced() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE bad record;
BEGIN
  SELECT currency, sum(amount) AS s INTO bad FROM fin_journal_lines WHERE entry_id = NEW.id GROUP BY currency HAVING sum(amount) <> 0 LIMIT 1;
  IF FOUND THEN RAISE EXCEPTION 'journal entry % does not balance (% off by %)', NEW.id, bad.currency, bad.s; END IF;
  IF NOT EXISTS (SELECT 1 FROM fin_journal_lines WHERE entry_id = NEW.id) THEN RAISE EXCEPTION 'journal entry % has no lines', NEW.id; END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER fin_entry_balanced AFTER INSERT ON fin_journal DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fin_entry_balanced();
`
  },
  {
    version: 2,
    name: 'backed economy',
    sql: `
-- Money set aside (prizes, budgets, gift cards), revenue not yet earned, taxes owed and amounts
-- owed to sellers are obligations: they can reach zero but never flip.
ALTER TABLE fin_account_balances ADD CONSTRAINT fin_reserved_never_positive CHECK (NOT (account LIKE 'reserved:%' AND amount > 0));
ALTER TABLE fin_account_balances ADD CONSTRAINT fin_deferred_never_positive CHECK (NOT (account LIKE 'deferred:%' AND amount > 0));
ALTER TABLE fin_account_balances ADD CONSTRAINT fin_tax_never_positive CHECK (NOT (account LIKE 'tax:%' AND amount > 0));
ALTER TABLE fin_account_balances ADD CONSTRAINT fin_giftcard_never_positive CHECK (NOT (account LIKE 'giftcard:%' AND amount > 0));
-- One sale per request key and player: a double click can never charge twice.
CREATE UNIQUE INDEX fin_sale_request ON fin_records ((data->>'userId'), (data->>'requestKey')) WHERE kind = 'shopOrders' AND data->>'requestKey' IS NOT NULL;
`
  },
  {
    version: 3,
    name: 'commit receipts',
    sql: `
-- One row per website commit, written inside that commit's transaction. When the website never
-- got the answer (a timeout), this row says for certain whether the commit happened.
CREATE TABLE fin_commits (id text PRIMARY KEY, committed_at timestamptz NOT NULL DEFAULT now());
`
  }
];

module.exports = { MIGRATIONS };
