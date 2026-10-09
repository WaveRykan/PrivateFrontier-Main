// Release B2-0 (not active): PostgreSQL schema for TokenBlox's non-money data, in its own schema
// `app`, next to the finance store's `fin_*` tables (which this file never touches).
//
// Append-only like the finance schema: never edit a migration that has shipped, add a new one.
// Each applied migration's text is fingerprinted; a changed migration is refused at start-up.
//
// Hard constraints in v1 are only the ones the data already guarantees (unique record ids, one
// join row per player per match or tournament). Invariants the application enforces today (one
// open match per player, one open ticket per player, unique Discord ids, ...) are checked by
// `scripts/appstore-verify.js --invariants`; they become database constraints in B2-1, once the
// check passes on the data that will be migrated.
const crypto = require('crypto');

// Every row table: id, position in the list, derived columns, the exact JSON text of the record.
const base = (name, cols) => `
CREATE TABLE app.${name} (
  id text PRIMARY KEY,
  ord bigint NOT NULL,
${cols.map((c) => '  ' + c + ',').join('\n')}
  version bigint NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  data json NOT NULL
);
CREATE INDEX ${name}_ord ON app.${name} (ord);`;
const child = (name, parent, cols = []) => `
CREATE TABLE app.${name} (
  parent_id text NOT NULL REFERENCES app.${parent} (id) ON DELETE CASCADE,
  seq integer NOT NULL CHECK (seq >= 0),
${cols.map((c) => '  ' + c + ',').join('\n')}
  data json NOT NULL,
  PRIMARY KEY (parent_id, seq)
);`;

const MIGRATIONS = [
  {
    version: 1,
    name: 'non-money data: players, sessions, matches, tournaments, teams, tickets, notifications, audit',
    sql: `
CREATE TABLE app.collections (
  key text PRIMARY KEY,
  ord integer NOT NULL,
  kind text NOT NULL CHECK (kind IN ('table', 'records', 'meta', 'settings', 'finance'))
);
CREATE TABLE app.meta (
  key text PRIMARY KEY,
  version bigint NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  data json NOT NULL
);
CREATE TABLE app.records (
  collection text NOT NULL,
  id text NOT NULL,
  ord bigint NOT NULL,
  version bigint NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  data json NOT NULL,
  PRIMARY KEY (collection, id)
);
CREATE INDEX records_ord ON app.records (collection, ord);
${base('users', ['discord_id text', 'username_lower text', 'roblox_user_id text', 'rating integer', 'rated_matches integer', 'staff_role text', 'is_admin boolean NOT NULL DEFAULT false', 'banned_at timestamptz', 'created_at timestamptz'])}
CREATE INDEX users_discord ON app.users (discord_id);
CREATE INDEX users_username ON app.users (username_lower);
CREATE INDEX users_roblox ON app.users (roblox_user_id) WHERE roblox_user_id IS NOT NULL;
CREATE INDEX users_rating ON app.users (rating DESC NULLS LAST);
CREATE INDEX users_created ON app.users (created_at);
${base('sessions', ['user_id text', 'token_hash text', 'expires_at timestamptz'])}
CREATE INDEX sessions_user ON app.sessions (user_id);
CREATE INDEX sessions_token ON app.sessions (token_hash) WHERE token_hash IS NOT NULL;
CREATE INDEX sessions_expires ON app.sessions (expires_at);
${base('matches', ['status text', 'game text', 'mode text', 'region text', 'visibility text', 'prize_type text', 'tournament_id text', 'creator_id text', 'created_at timestamptz', 'started_at timestamptz', 'settled_at timestamptz'])}
CREATE INDEX matches_open ON app.matches (created_at DESC) WHERE status IN ('waiting', 'ready', 'active', 'confirming', 'disputed', 'staff_review');
CREATE INDEX matches_tournament ON app.matches (tournament_id) WHERE tournament_id IS NOT NULL;
CREATE INDEX matches_settled ON app.matches (settled_at);
CREATE INDEX matches_creator ON app.matches (creator_id);
${child('match_events', 'matches', ['created_at timestamptz'])}
${child('match_chat', 'matches', ['user_id text', 'created_at timestamptz'])}
CREATE TABLE app.match_players (
  parent_id text NOT NULL REFERENCES app.matches (id) ON DELETE CASCADE,
  user_id text NOT NULL,
  side text NOT NULL,
  PRIMARY KEY (parent_id, user_id)
);
CREATE INDEX match_players_user ON app.match_players (user_id);
${base('tournaments', ['status text', 'game text', 'starts_at timestamptz', 'created_at timestamptz', 'deleted_at timestamptz'])}
CREATE INDEX tournaments_status ON app.tournaments (status);
CREATE TABLE app.tournament_players (
  parent_id text NOT NULL REFERENCES app.tournaments (id) ON DELETE CASCADE,
  user_id text NOT NULL,
  PRIMARY KEY (parent_id, user_id)
);
CREATE INDEX tournament_players_user ON app.tournament_players (user_id);
${base('teams', ['created_at timestamptz'])}
${base('support_tickets', ['user_id text', 'status text', 'category text', 'claimed_by text', 'created_at timestamptz', 'resolved_at timestamptz'])}
CREATE INDEX support_tickets_user ON app.support_tickets (user_id);
CREATE INDEX support_tickets_status ON app.support_tickets (status);
${child('support_messages', 'support_tickets', ['discord_message_id text', 'created_at timestamptz'])}
CREATE INDEX support_messages_discord ON app.support_messages (discord_message_id) WHERE discord_message_id IS NOT NULL;
${base('notifications', ['user_id text', 'type text', 'created_at timestamptz', 'read_at timestamptz', 'dm_delivered_at timestamptz'])}
CREATE INDEX notifications_user ON app.notifications (user_id, created_at DESC);
CREATE INDEX notifications_unread ON app.notifications (user_id) WHERE read_at IS NULL;
CREATE INDEX notifications_dm ON app.notifications (created_at) WHERE dm_delivered_at IS NULL;
${base('audit_log', ['actor_user_id text', 'action text', 'target_type text', 'target_id text', 'created_at timestamptz'])}
CREATE INDEX audit_log_created ON app.audit_log (created_at);
CREATE INDEX audit_log_actor ON app.audit_log (actor_user_id);
CREATE INDEX audit_log_target ON app.audit_log (target_type, target_id);
${base('security_events', ['type text', 'severity text', 'ip text', 'user_id text', 'at timestamptz'])}
CREATE INDEX security_events_at ON app.security_events (at);
CREATE INDEX security_events_type ON app.security_events (type);
-- A receipt per commit, written in the same transaction: a commit whose answer was lost is
-- settled by reading this table, never by guessing (the finance store's fin_commits rule).
CREATE TABLE app.commits (
  id text PRIMARY KEY,
  kind text NOT NULL,
  row_count integer NOT NULL,
  committed_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE app.imports (
  id text PRIMARY KEY REFERENCES app.commits (id),
  source_sha256 text NOT NULL,
  counts json NOT NULL,
  note text,
  imported_at timestamptz NOT NULL DEFAULT now()
);`
  }
];

const fingerprint = (sql) => crypto.createHash('sha256').update(sql).digest('hex');

module.exports = { MIGRATIONS, fingerprint };
