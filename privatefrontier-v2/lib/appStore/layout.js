// Release B2-0 (preparation, not active): how TokenBlox's non-money data maps to PostgreSQL rows.
// See docs/performance/RELEASE_B2_PLAN.md. Nothing here is used by the running site yet.
//
// Every record keeps its complete JSON text in a `data` column (PostgreSQL `json`, which keeps the
// text exactly, key order included), plus a position (`ord`) so lists come back in the same order.
// Columns next to `data` are copies of fields that pages search, sort or join on; they are always
// derived from `data` and never read back. Large child lists (match events and chat, ticket
// messages) live in their own tables so adding one line does not rewrite the parent; a small
// placeholder keeps their place inside the parent's JSON.

// Owned by the finance store (lib/financeStore): never written by the app store.
const FINANCE_OWNED_KEYS = new Set(['ledger', 'finance', 'giftCards']);
const FINANCE_OWNED_SETTINGS = ['finance', 'countries'];

// Placeholders inside stored JSON. The importer refuses data that already contains these keys.
const CHILD_MARK = '__appstoreChild';
const FINANCE_MARK = '__appstoreFinance';

const ts = (v) => { if (v === null || v === undefined || v === '') return null; const t = Date.parse(v); return Number.isFinite(t) ? new Date(t).toISOString() : null; };
const str = (v) => (v === null || v === undefined || v === '' ? null : String(v));
const int = (v) => (Number.isSafeInteger(Number(v)) && v !== null && v !== '' && v !== undefined ? Number(v) : null);
const bool = (v) => Boolean(v);

// One entry per collection that gets its own table. `cols` derive indexed columns from a record.
// `children` move list fields to child tables; `derived` keep join tables (rebuilt from `data`).
const TABLES = {
  users: {
    table: 'users',
    cols: { discord_id: (r) => str(r.discordId), username_lower: (r) => (r.username ? String(r.username).toLowerCase() : null), roblox_user_id: (r) => str(r.connections?.roblox?.userId), rating: (r) => int(r.rating), rated_matches: (r) => int(r.ratedMatches), staff_role: (r) => str(r.staffRole), is_admin: (r) => bool(r.isAdmin), banned_at: (r) => ts(r.bannedAt), created_at: (r) => ts(r.createdAt) }
  },
  sessions: {
    table: 'sessions',
    cols: { user_id: (r) => str(r.userId), token_hash: (r) => str(r.tokenHash), expires_at: (r) => ts(r.expiresAt) }
  },
  matches: {
    table: 'matches',
    cols: { status: (r) => str(r.status), game: (r) => str(r.game), mode: (r) => str(r.mode), region: (r) => str(r.region), visibility: (r) => str(r.visibility), prize_type: (r) => str(r.prizeType), tournament_id: (r) => str(r.tournamentId), creator_id: (r) => str(r.creatorId), created_at: (r) => ts(r.createdAt), started_at: (r) => ts(r.startedAt), settled_at: (r) => ts(r.settledAt) },
    children: { events: 'match_events', chat: 'match_chat' },
    derived: {
      match_players: (r) => {
        const out = [], seen = new Set();
        for (const [side, ids] of [['creator', Array.isArray(r.creatorPlayerIds) && r.creatorPlayerIds.length ? r.creatorPlayerIds : [r.creatorId]], ['joiner', Array.isArray(r.joinerPlayerIds) && r.joinerPlayerIds.length ? r.joinerPlayerIds : [r.joinerId]]]) {
          for (const u of ids) if (u && typeof u === 'string' && !seen.has(u)) { seen.add(u); out.push({ user_id: u, side }); }
        }
        return out;
      }
    }
  },
  tournaments: {
    table: 'tournaments',
    cols: { status: (r) => str(r.status), game: (r) => str(r.game), starts_at: (r) => ts(r.startsAt), created_at: (r) => ts(r.createdAt), deleted_at: (r) => ts(r.deletedAt) },
    derived: { tournament_players: (r) => [...new Set((Array.isArray(r.playerIds) ? r.playerIds : []).filter((u) => typeof u === 'string' && u))].map((u) => ({ user_id: u })) }
  },
  teams: { table: 'teams', cols: { created_at: (r) => ts(r.createdAt) } },
  supportRequests: {
    table: 'support_tickets',
    cols: { user_id: (r) => str(r.userId), status: (r) => str(r.status), category: (r) => str(r.category), claimed_by: (r) => str(r.claimedByDiscordId), created_at: (r) => ts(r.createdAt), resolved_at: (r) => ts(r.resolvedAt) },
    children: { messages: 'support_messages' }
  },
  notifications: {
    table: 'notifications',
    cols: { user_id: (r) => str(r.userId), type: (r) => str(r.type), created_at: (r) => ts(r.createdAt), read_at: (r) => ts(r.readAt), dm_delivered_at: (r) => ts(r.dmDeliveredAt) }
  },
  auditLog: {
    table: 'audit_log',
    cols: { actor_user_id: (r) => str(r.actorUserId), action: (r) => str(r.action), target_type: (r) => str(r.targetType), target_id: (r) => str(r.targetId), created_at: (r) => ts(r.createdAt) }
  },
  securityEvents: {
    table: 'security_events',
    cols: { type: (r) => str(r.type), severity: (r) => str(r.severity), ip: (r) => str(r.ip), user_id: (r) => str(r.userId), at: (r) => ts(r.at) }
  }
};

// Columns of each child table besides parent_id, seq and data.
const CHILD_COLS = {
  match_events: { created_at: (r) => ts(r?.createdAt) },
  match_chat: { user_id: (r) => str(r?.userId), created_at: (r) => ts(r?.createdAt) },
  support_messages: { discord_message_id: (r) => str(r?.discordMessageId), created_at: (r) => ts(r?.createdAt) }
};
const DERIVED_COLS = { match_players: ['user_id', 'side'], tournament_players: ['user_id'] };

module.exports = { FINANCE_OWNED_KEYS, FINANCE_OWNED_SETTINGS, CHILD_MARK, FINANCE_MARK, TABLES, CHILD_COLS, DERIVED_COLS };
