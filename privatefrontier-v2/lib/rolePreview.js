// Preview as role (owner only, Admin → Roles). The owner sees TokenBlox as a Staff member or a
// Moderator would: pages are drawn for a stand-in of the owner's own account with that role and the
// role's permissions (no personal overrides). It is a read-only view:
//   - only the owner's session is marked (session.previewRole / previewUntil); the account, its role
//     and its permissions never change, and it ends by itself after PREVIEW_MS;
//   - while it is on, every request that could change something is refused (anything but GET/HEAD,
//     and the few GET pages that call other services), except "Exit preview" and signing out;
//   - the stand-in is a copy for this request only, never saved, so nothing can be done in another
//     identity: it is still the owner's own account id, with fewer permissions, not more;
//   - every page shows that it is a preview; starting and ending it are audited.
const roles = require('./roles');

const PREVIEW_MS = 30 * 60000;
const ROLES = ['admin', 'mod'];
// Allowed while previewing: leave the preview, sign out.
const ALWAYS = new Set(['/admin/preview/exit', '/logout']);
// GET pages that call another service or change something (payment pages, account linking,
// Roblox lookups, sign-in): closed during a preview.
const BLOCKED_GET = [/^\/wallet\/orders\/[^/]+\/pay$/, /^\/connections\//, /^\/onboarding\/roblox/, /^\/auth\//, /^\/login/];

function active(session, user, nowMs = Date.now()) {
  return Boolean(session && ROLES.includes(session.previewRole) && Date.parse(session.previewUntil || 0) > nowMs && roles.isOwner(user));
}
// The owner as the previewed role, for this request only (never stored).
function standIn(user, session) {
  const copy = { ...user, staffRole: session.previewRole, isAdmin: true, permissionOverrides: { grant: [], deny: [] } };
  Object.defineProperty(copy, 'previewRole', { value: session.previewRole, enumerable: false });
  Object.defineProperty(copy, 'previewUntil', { value: session.previewUntil, enumerable: false });
  return copy;
}
// What a request may do while the owner previews a role.
function refused(method, pathname) {
  if (ALWAYS.has(pathname)) return false;
  if (method !== 'GET' && method !== 'HEAD') return true;
  return BLOCKED_GET.some((re) => re.test(pathname));
}
function start(db, session, owner, role, nowMs = Date.now()) {
  if (!roles.isOwner(owner)) return { error: 'Only the owner can preview a role.' };
  if (!ROLES.includes(role)) return { error: 'Choose Staff or Moderator.' };
  if (!session) return { error: 'Sign in again first.' };
  session.previewRole = role;
  session.previewUntil = new Date(nowMs + PREVIEW_MS).toISOString();
  require('./store').audit(db, { actorUserId: owner.id, action: 'role_preview_started', targetType: 'role', targetId: role, after: { role, until: session.previewUntil } });
  return { ok: true };
}
function stop(db, session, owner) {
  if (!session?.previewRole) return { ok: true, noop: true };
  const role = session.previewRole;
  delete session.previewRole; delete session.previewUntil;
  require('./store').audit(db, { actorUserId: owner?.id || null, action: 'role_preview_ended', targetType: 'role', targetId: role, after: { role } });
  return { ok: true };
}

module.exports = { PREVIEW_MS, ROLES, active, standIn, refused, start, stop };
