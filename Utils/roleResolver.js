import { PREK_ROLES, normalizePrekRole } from "./prekConstants.js";
import { PERMISSIONS, hasGrantedPermission } from "./permissions.js";

export const escapeRegex = (str) =>
  String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Normalizes a zone or zones list into a deduplicated array of trimmed strings.
 */
export const normalizeZonesList = (zoneInput, zonesInput) => {
  const collected = [];
  const pushVal = (val) => {
    if (val === undefined || val === null) return;
    if (Array.isArray(val)) {
      val.forEach(pushVal);
      return;
    }
    String(val)
      .split(/[,;]/)
      .map((s) => s.trim())
      .filter(Boolean)
      .forEach((s) => collected.push(s));
  };

  pushVal(zonesInput);
  pushVal(zoneInput);

  const seen = new Set();
  const unique = [];
  for (const z of collected) {
    const lower = z.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      unique.push(z);
    }
  }
  return unique;
};

export const normalizeClustersList = (clusterInput, clustersInput) =>
  normalizeZonesList(clusterInput, clustersInput);

export const hasClusterAccess = (scope, targetCluster) => {
  if (!scope) return false;
  if (scope.isNational || scope.isRSO || scope.isScopedNationalHead) return true;
  if (!targetCluster) return false;
  const targetLower = String(targetCluster).trim().toLowerCase();
  const scopeClusters =
    Array.isArray(scope.clusters) && scope.clusters.length > 0
      ? scope.clusters
      : scope.cluster
      ? [scope.cluster]
      : [];
  return scopeClusters.some((c) => c.toLowerCase() === targetLower);
};

/**
 * Checks whether a user's scope grants access to a target zone name (case-insensitive).
 */
export const hasZoneAccess = (scope, targetZone) => {
  if (!scope) return false;
  if (scope.isNational) return true;
  if (!targetZone) return false;
  const targetLower = String(targetZone).trim().toLowerCase();
  const scopeZones = Array.isArray(scope.zones) && scope.zones.length > 0
    ? scope.zones
    : scope.zone
    ? [scope.zone]
    : [];
  return scopeZones.some((z) => z.toLowerCase() === targetLower);
};

/**
 * Builds case-insensitive exact-match RegExp array for $in queries on zone fields.
 */
export const buildZoneRegexList = (zones) =>
  (Array.isArray(zones) ? zones : [])
    .map((z) => String(z).trim())
    .filter(Boolean)
    .map((z) => new RegExp(`^${escapeRegex(z)}$`, "i"));

/**
 * Returns normalized role and scope flags for the authenticated user.
 * - Central: National access (all zones)
 * - National Head: Scoped to zones of their assigned RSOs (or national if unscoped legacy token)
 * - RSO: Strict assigned zone(s) access (supports single or multiple zones; zero access to unassigned zones)
 * - BM: Strict cluster / zone access
 * - AOM: Strict assigned centre(s) access
 * - Feedback Team: Strict assigned centre(s) access (same data scope as AOM)
 * - Any role granted the `data.view_all` permission: National access
 */
export const getUserScope = (req) => {
  const rawRole = req.user?.role;
  const role = normalizePrekRole(rawRole) || rawRole;
  const isScopedNationalHead =
    role === PREK_ROLES.NATIONAL_HEAD &&
    (Boolean(req.user?.scopedToNationalHead) || Array.isArray(req.user?.zones));
  const hasViewAllGrant = hasGrantedPermission(req.user, PERMISSIONS.DATA_VIEW_ALL);
  const isNational =
    role === PREK_ROLES.CENTRAL ||
    rawRole === "superAdmin" ||
    (role === PREK_ROLES.NATIONAL_HEAD && !isScopedNationalHead) ||
    hasViewAllGrant;
  const zones = normalizeZonesList(req.user?.zone, req.user?.zones);
  const zone = req.user?.zone ? String(req.user.zone).trim() : (zones[0] || "");
  const clusters = normalizeClustersList(req.user?.cluster, req.user?.clusters);
  const cluster = req.user?.cluster ? String(req.user.cluster).trim() : (clusters[0] || "");
  const centres = Array.isArray(req.user?.centres)
    ? req.user.centres.map((c) => String(c).trim()).filter(Boolean)
    : [];

  return {
    role,
    rawRole,
    isNational,
    isCentral: role === PREK_ROLES.CENTRAL || rawRole === "superAdmin",
    isNationalHead: role === PREK_ROLES.NATIONAL_HEAD,
    isScopedNationalHead,
    isRSO: role === PREK_ROLES.RSO,
    isBM: role === PREK_ROLES.BM,
    isAOM: role === PREK_ROLES.AOM,
    isFeedbackTeam: role === PREK_ROLES.FEEDBACK_TEAM,
    // Roles whose data access is limited to their assigned centre(s)
    isCentreScoped: role === PREK_ROLES.AOM || role === PREK_ROLES.FEEDBACK_TEAM,
    hasViewAllGrant,
    zone,
    zones,
    cluster,
    clusters,
    centres,
  };
};

/**
 * Role-Based Access Control Query Scoping (BRD v1.1 Section 5 & FR-1.3)
 * Enforces data visibility scoped strictly to user's reporting hierarchy:
 * - Central: National, full access (sees all zones)
 * - National Head: National strategic oversight (sees all zones)
 * - Regional Safety Officer (RSO): Full zone only (multiple RSOs in the same zone share access; NEVER sees other zones)
 * - Business Manager (BM): Cluster of areas within a zone
 * - Area Operations Manager (AOM): Own centre(s) / local area
 * - Feedback Team: Own centre(s) only
 * - Any user granted `data.view_all`: National, full access
 */
export const buildQueryWithRole = (req, extraFilters = {}, options = {}) => {
  const {
    role,
    rawRole,
    isScopedNationalHead,
    isCentreScoped,
    hasViewAllGrant,
    zones: userZones,
    clusters: userClusters,
    centres: userCentres,
  } = getUserScope(req);

  let filter = {};

  if (role === PREK_ROLES.CENTRAL || rawRole === "superAdmin") {
    // National, full access across all zones
  } else if (hasViewAllGrant) {
    // Central granted this user national data visibility (data.view_all)
  } else if (role === PREK_ROLES.NATIONAL_HEAD && !isScopedNationalHead) {
    // Legacy/unscoped National Head: national visibility across all zones
  } else if (role === PREK_ROLES.RSO || isScopedNationalHead) {
    // RSO or National Head scoped to assigned RSOs' zones
    if (userZones.length > 0) {
      filter.$or = userZones.flatMap((z) => {
        const escapedZone = escapeRegex(z);
        return [
          { zone: { $regex: `^${escapedZone}$`, $options: "i" } },
          { region: { $regex: `^${escapedZone}$`, $options: "i" } },
        ];
      });
    } else {
      // Fail-closed: RSO or scoped National Head without assigned zones cannot view any zone's data
      filter.zone = { $in: [] };
    }
  } else if (role === PREK_ROLES.BM) {
    // Business Manager is STRICTLY scoped to their assigned cluster(s) & centres inside those clusters
    // NEVER widens to the full zone (guarantees horizontal BM vs BM peer isolation)
    const clusterConditions = [];
    userClusters.forEach((c) => {
      clusterConditions.push({ cluster: c });
      clusterConditions.push({ cluster: { $regex: `^${escapeRegex(c)}$`, $options: "i" } });
    });
    const extraClusterCentres = Array.isArray(options.clusterCentres) ? options.clusterCentres : [];
    const combinedCentres = Array.from(new Set([...userCentres, ...extraClusterCentres].filter(Boolean)));
    if (combinedCentres.length > 0) {
      clusterConditions.push({ centreName: { $in: combinedCentres } });
    }
    if (clusterConditions.length > 0) {
      filter.$or = clusterConditions;
    } else {
      // Fail-closed: BM without an assigned cluster or centres cannot view any data
      filter.cluster = { $in: [] };
    }
  } else if (isCentreScoped) {
    // AOM / Feedback Team are STRICTLY scoped to their assigned centre(s) only
    if (userCentres.length > 0) {
      filter.centreName = { $in: userCentres };
    } else if (req.user?.area) {
      filter.centreName = req.user.area;
    } else {
      // Fail-closed: AOM without assigned centres cannot view peer or other centres' incidents
      filter.centreName = { $in: [] };
    }
  } else {
    throw new Error("You are not authorized to perform this action.");
  }

  // Merge incoming query parameters dynamically without allowing scope escape
  const queryFilters = { ...(req.query || {}) };

  const excludeFields = [
    "page",
    "limit",
    "search",
    "q",
    "sort",
    "month",
    "startDate",
    "endDate",
    "explain",
    "benchmark",
    "includeStats",
    "summary",
    "centre",
    "school",
    "schoolName",
    "type",
    "incidentType",
    "subCategory",
  ];
  excludeFields.forEach((field) => delete queryFilters[field]);

  const extraAndConditions = [];

  Object.keys(queryFilters).forEach((key) => {
    const val = queryFilters[key];
    if (val === undefined || val === "") return;

    const strVal = String(val).trim();
    if (!strVal || strVal.toLowerCase() === "all") return;

    // Never allow query params to overwrite mandatory RBAC scope keys
    if (key === "zone" || key === "region") {
      if (
        role === PREK_ROLES.RSO ||
        isScopedNationalHead ||
        role === PREK_ROLES.BM ||
        isCentreScoped
      ) {
        const escapedVal = escapeRegex(strVal);
        extraAndConditions.push({
          $or: [
            { zone: { $regex: `^${escapedVal}$`, $options: "i" } },
            { region: { $regex: `^${escapedVal}$`, $options: "i" } },
          ],
        });
        return;
      }
    }

    if (key === "cluster" && (role === PREK_ROLES.BM || isCentreScoped)) {
      extraAndConditions.push({
        cluster: { $regex: `^${escapeRegex(strVal)}$`, $options: "i" },
      });
      return;
    }

    if (key === "centreName" && (isCentreScoped || role === PREK_ROLES.BM)) {
      extraAndConditions.push({
        centreName: { $regex: `^${escapeRegex(strVal)}$`, $options: "i" },
      });
      return;
    }

    filter[key] = val;
  });

  if (extraFilters && Object.keys(extraFilters).length > 0) {
    if (extraFilters.$or && filter.$or) {
      extraAndConditions.push(extraFilters);
    } else {
      Object.assign(filter, extraFilters);
    }
  }

  if (extraAndConditions.length > 0) {
    const baseFilter = { ...filter };
    filter = { $and: [baseFilter, ...extraAndConditions] };
  }

  return filter;
};

export default buildQueryWithRole;
