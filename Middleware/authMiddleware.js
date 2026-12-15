import jwt from "jsonwebtoken";
import authCache from "../Utils/authCache.js";
import User from "../Models/user.js";
import { PREK_ROLES, normalizePrekRole } from "../Utils/prekConstants.js";
import { normalizeClustersList, normalizeZonesList } from "../Utils/roleResolver.js";

export const authenticateUser = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({ success: false, message: "No token provided" });
    }

    const token = authHeader.split(" ")[1];
    const secret = process.env.JWT_SECRET || "prek-default-secret-key-2026";
    const decoded = jwt.verify(token, secret);

    const userId = decoded.id;
    const { role, loginAccess } = decoded;

    if (role !== "superAdmin" && loginAccess === false) {
      return res.status(401).json({
        success: false,
        message: "Your login access is denied",
      });
    }

    // Check Cache
    const cachedUser = authCache.get(userId);

    if (cachedUser) {
      req.user = cachedUser;
      return next();
    }

    let userZones = Array.isArray(decoded.zones)
      ? decoded.zones.map((z) => String(z).trim()).filter(Boolean)
      : decoded.zone
      ? [String(decoded.zone).trim()]
      : [];
    let scopedToNationalHead = Boolean(decoded.scopedToNationalHead);

    // Dynamically resolve assigned RSOs' zones for National Head on cache miss
    if (normalizePrekRole(decoded.role) === PREK_ROLES.NATIONAL_HEAD) {
      const assignedRSOs = await User.find({
        role: PREK_ROLES.RSO,
        nationalHead: userId,
        isActive: true,
        isDeleted: { $ne: true },
      })
        .select("zone zones")
        .lean();
      userZones = normalizeZonesList(
        null,
        assignedRSOs.flatMap((r) => normalizeZonesList(r.zone, r.zones))
      );
      scopedToNationalHead = true;
    }

    const userClusters = normalizeClustersList(decoded.cluster, decoded.clusters);

    // Load permission grants from the database (not the token) so grants/revokes by
    // Central take effect as soon as the auth cache entry is invalidated.
    let userPermissions = [];
    if (role !== "superAdmin" && normalizePrekRole(role) !== PREK_ROLES.CENTRAL) {
      const permDoc = await User.findById(userId).select("permissions").lean();
      userPermissions = Array.isArray(permDoc?.permissions) ? permDoc.permissions : [];
    }

    const userContext = {
      id: decoded.id,
      name: decoded.name || decoded.username,
      username: decoded.username,
      email: decoded.email,
      role: decoded.role,
      zone: (scopedToNationalHead ? userZones[0] : decoded.zone) || userZones[0] || null,
      zones: userZones,
      scopedToNationalHead,
      cluster: decoded.cluster || userClusters[0] || null,
      clusters: userClusters,
      centres: decoded.centres || [],
      permissions: userPermissions,
      loginAccess: decoded.loginAccess ?? true,
    };

    // Save to Cache
    authCache.set(userId, userContext);

    req.user = userContext;
    next();
  } catch (error) {
    if (error.name === "TokenExpiredError") {
      return res.status(401).json({
        success: false,
        message: "Access token expired. Please refresh your session using /auth/refresh-token.",
        code: "TOKEN_EXPIRED",
      });
    }
    console.error("Auth error:", error.message);
    return res.status(401).json({ success: false, message: "Invalid or expired token" });
  }
};

export default authenticateUser;
