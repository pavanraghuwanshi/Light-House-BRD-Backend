/**
 * ============================================================================
 * Per-User Permission Grants
 * ============================================================================
 * Central (All-Activity Admin) keeps every capability by role. On top of the
 * fixed role hierarchy, Central can grant individual users extra permissions
 * (stored on User.permissions). A granted permission unlocks the matching
 * action for that one user, without changing their role.
 *
 * Only Central / superAdmin can grant or revoke permissions; that ability is
 * never itself delegable. Users holding a delegated permission can never act
 * on Central accounts or create/promote users to Central.
 * ============================================================================
 */
import { PREK_ROLES, normalizePrekRole, canRoleCloseIncident } from "./prekConstants.js";

export const PERMISSIONS = Object.freeze({
  // User management
  USERS_VIEW: "users.view",
  USERS_CREATE: "users.create",
  USERS_UPDATE: "users.update",
  USERS_DELETE: "users.delete",
  USERS_STATUS: "users.status",
  USERS_RESET_PASSWORD: "users.reset_password",
  USERS_BULK_IMPORT: "users.bulk_import",

  // Master data management
  ZONES_MANAGE: "zones.manage",
  CLUSTERS_MANAGE: "clusters.manage",
  CENTRES_MANAGE: "centres.manage",

  // Incidents & reporting
  DATA_VIEW_ALL: "data.view_all",
  INCIDENTS_UPDATE: "incidents.update",
  INCIDENTS_CLOSE_ANY: "incidents.close_any",
  INCIDENTS_DELETE: "incidents.delete",
  AUDIT_LOGS_VIEW: "audit_logs.view",
});

export const PERMISSION_CATALOG = Object.freeze([
  { key: PERMISSIONS.USERS_VIEW, group: "Users", description: "List all users across every zone (passwords stay hidden)." },
  { key: PERMISSIONS.USERS_CREATE, group: "Users", description: "Create user accounts (cannot create Central accounts)." },
  { key: PERMISSIONS.USERS_UPDATE, group: "Users", description: "Edit user details and assignments (cannot edit Central accounts or promote to Central)." },
  { key: PERMISSIONS.USERS_DELETE, group: "Users", description: "Soft-delete and restore user accounts, and view the deleted-users list." },
  { key: PERMISSIONS.USERS_STATUS, group: "Users", description: "Activate, deactivate and unlock user accounts." },
  { key: PERMISSIONS.USERS_RESET_PASSWORD, group: "Users", description: "Reset other users' passwords without their old password." },
  { key: PERMISSIONS.USERS_BULK_IMPORT, group: "Users", description: "Bulk import RSOs and BMs from Excel/CSV/JSON." },
  { key: PERMISSIONS.ZONES_MANAGE, group: "Master Data", description: "Create, edit, delete, restore and bulk import zones." },
  { key: PERMISSIONS.CLUSTERS_MANAGE, group: "Master Data", description: "Create, edit, delete, restore and bulk import clusters." },
  { key: PERMISSIONS.CENTRES_MANAGE, group: "Master Data", description: "Create, edit, delete and restore centres." },
  { key: PERMISSIONS.DATA_VIEW_ALL, group: "Incidents", description: "National data scope: see incidents, dashboards, zones, clusters and centres across all zones." },
  { key: PERMISSIONS.INCIDENTS_UPDATE, group: "Incidents", description: "Edit incidents and change their status (Feedback Team needs this; other roles already can)." },
  { key: PERMISSIONS.INCIDENTS_CLOSE_ANY, group: "Incidents", description: "Close incidents of any severity, overriding the escalation-matrix closure rule." },
  { key: PERMISSIONS.INCIDENTS_DELETE, group: "Incidents", description: "Permanently delete incidents." },
  { key: PERMISSIONS.AUDIT_LOGS_VIEW, group: "Incidents", description: "View the audit trail." },
]);

export const ALL_PERMISSION_KEYS = Object.freeze(PERMISSION_CATALOG.map((p) => p.key));

/**
 * Central / superAdmin implicitly holds every permission.
 */
export const isCentralUser = (user) => {
  if (!user) return false;
  return user.role === "superAdmin" || normalizePrekRole(user.role) === PREK_ROLES.CENTRAL;
};

/**
 * True only if the permission was explicitly granted to this user (ignores role).
 */
export const hasGrantedPermission = (user, permission) =>
  Boolean(user && Array.isArray(user.permissions) && user.permissions.includes(permission));

/**
 * True if the user may perform the action: Central by role, anyone else by grant.
 */
export const canPerform = (user, permission) =>
  isCentralUser(user) || hasGrantedPermission(user, permission);

/**
 * Cleans a client-supplied permission list. Returns { permissions } or { error, invalid }.
 */
export const sanitizePermissions = (input) => {
  if (input === undefined || input === null) return { permissions: [] };
  const list = Array.isArray(input)
    ? input
    : String(input)
        .split(/[,;]/)
        .map((s) => s.trim());
  const cleaned = Array.from(
    new Set(list.map((p) => String(p || "").trim().toLowerCase()).filter(Boolean))
  );
  const invalid = cleaned.filter((p) => !ALL_PERMISSION_KEYS.includes(p));
  if (invalid.length > 0) {
    return {
      error: `Invalid permission(s): ${invalid.join(", ")}. Allowed: ${ALL_PERMISSION_KEYS.join(", ")}.`,
      invalid,
    };
  }
  return { permissions: cleaned };
};

/**
 * Delegated (non-Central) users can never act on a Central account.
 * Returns an error message string if blocked, otherwise null.
 */
export const getCentralTargetBlock = (requester, targetUser) => {
  if (isCentralUser(requester)) return null;
  if (targetUser && isCentralUser(targetUser)) {
    return "Access denied: Only Central administrators can manage Central accounts.";
  }
  return null;
};

/**
 * FR-7.2 closure rule by role, or any severity if Central granted `incidents.close_any`.
 */
export const canUserCloseIncident = (user, severity) =>
  canRoleCloseIncident(user?.role, severity) ||
  hasGrantedPermission(user, PERMISSIONS.INCIDENTS_CLOSE_ANY);
