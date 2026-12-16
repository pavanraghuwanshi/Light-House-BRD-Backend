import mongoose from "mongoose";
import User from "../Models/user.js";
import Centre from "../Models/centre.js";
import Cluster from "../Models/cluster.js";
import jwt from "jsonwebtoken";
import { comparePassword, encrypt, decrypt } from "../Utils/crypto.js";
import authCache from "../Utils/authCache.js";
import { PREK_ROLES, normalizePrekRole } from "../Utils/prekConstants.js";
import {
  escapeRegex,
  normalizeZonesList,
  normalizeClustersList,
  buildZoneRegexList,
} from "../Utils/roleResolver.js";
import recordAuditLog from "../Utils/auditLogger.js";
import {
  PERMISSIONS,
  PERMISSION_CATALOG,
  ALL_PERMISSION_KEYS,
  canPerform,
  isCentralUser,
  hasGrantedPermission,
  sanitizePermissions,
  getCentralTargetBlock,
} from "../Utils/permissions.js";
import {
  extractBulkRows,
  normalizeRowKeys,
  parseDelimitedList,
  pickRowField,
} from "../Utils/bulkImportHelper.js";

/**
 * Resolves and validates a National Head user reference for RSO assignment.
 */
const resolveNationalHeadRef = async (nationalHeadInput) => {
  if (
    nationalHeadInput === undefined ||
    nationalHeadInput === null ||
    String(nationalHeadInput).trim() === ""
  ) {
    return { nationalHeadId: null, nationalHeadUser: null };
  }

  const rawId =
    typeof nationalHeadInput === "object"
      ? nationalHeadInput._id || nationalHeadInput.id
      : nationalHeadInput;
  const cleanId = String(rawId || "").trim();

  if (!mongoose.Types.ObjectId.isValid(cleanId)) {
    return { error: `Invalid nationalHead user ID: '${cleanId}'.` };
  }

  const nhUser = await User.findOne({
    _id: cleanId,
    role: PREK_ROLES.NATIONAL_HEAD,
    isActive: true,
    isDeleted: { $ne: true },
  })
    .select("name username email role")
    .lean();

  if (!nhUser) {
    return {
      error: `National Head not found or inactive for ID '${cleanId}'. Please provide an active National Head user ID.`,
    };
  }

  return { nationalHeadId: nhUser._id, nationalHeadUser: nhUser };
};

/**
 * Resolves the union of zones from all active RSOs assigned to a National Head.
 */
const resolveNationalHeadZones = async (nationalHeadId) => {
  if (!nationalHeadId) return [];
  const assignedRSOs = await User.find({
    role: PREK_ROLES.RSO,
    nationalHead: nationalHeadId,
    isActive: true,
    isDeleted: { $ne: true },
  })
    .select("zone zones")
    .lean();

  return normalizeZonesList(
    null,
    assignedRSOs.flatMap((r) => normalizeZonesList(r.zone, r.zones))
  );
};

const isClusterOverlapConfirmed = (body) => {
  const val =
    body?.confirmClusterOverlap ??
    body?.forceAssignCluster ??
    body?.confirmMultiBM;
  return val === true || val === "true";
};

const findBmClusterConflicts = async (clustersList, excludeUserId = null) => {
  if (!Array.isArray(clustersList) || clustersList.length === 0) return null;
  const clusterRegexes = buildZoneRegexList(clustersList);
  const query = {
    role: PREK_ROLES.BM,
    $or: [{ cluster: { $in: clusterRegexes } }, { clusters: { $in: clusterRegexes } }],
    isActive: true,
    isDeleted: { $ne: true },
  };
  if (excludeUserId) {
    query._id = { $ne: excludeUserId };
  }
  const conflictingBMs = await User.find(query)
    .select("name username cluster clusters")
    .lean();
  if (conflictingBMs.length === 0) return null;

  const overlappingClusters = new Set();
  const formattedBMs = conflictingBMs.map((bm) => {
    const bmClusters = normalizeClustersList(bm.cluster, bm.clusters);
    const overlap = clustersList.filter((c) =>
      bmClusters.some((bc) => bc.toLowerCase() === c.toLowerCase())
    );
    overlap.forEach((c) => overlappingClusters.add(c));
    return {
      id: bm._id,
      name: bm.name,
      username: bm.username,
      cluster: bm.cluster,
      clusters: bmClusters,
      overlappingClusters: overlap,
    };
  });

  const overlapList = Array.from(overlappingClusters);
  const primaryConflict = formattedBMs[0];
  return {
    overlappingClusters: overlapList,
    conflictingBM: primaryConflict,
    conflictingBMs: formattedBMs,
    message: `Cluster '${overlapList.join(", ")}' is already managed by ${formattedBMs
      .map((b) => `${b.name} (@${b.username})`)
      .join(", ")}. Do you also want to assign this BM to the same cluster?`,
  };
};

const invalidateAuthCacheIds = (...ids) => {
  if (!authCache || !authCache.del) return;
  ids.forEach((id) => {
    if (id) authCache.del(id.toString());
  });
};

/**
 * Builds the hierarchical MongoDB filter for a National Head:
 * - RSOs explicitly assigned to this National Head
 * - BMs & AOMs in any zone covered by those RSOs (matching by user zone(s) OR cluster(s) in those zones)
 */
const buildNationalHeadHierarchyCondition = async (nhId, nhZones) => {
  const zonesList = Array.isArray(nhZones) ? nhZones : [];
  if (zonesList.length === 0) {
    return { role: PREK_ROLES.RSO, nationalHead: nhId };
  }

  const zoneRegexes = buildZoneRegexList(zonesList);
  const clustersInZones = await Cluster.find({
    zone: { $in: zoneRegexes },
    isDeleted: false,
  })
    .select("name")
    .lean();
  const clusterNames = clustersInZones.map((c) => c.name).filter(Boolean);

  const bmAomScopeOr = [{ zone: { $in: zoneRegexes } }, { zones: { $in: zoneRegexes } }];
  if (clusterNames.length > 0) {
    const clusterRegexes = buildZoneRegexList(clusterNames);
    bmAomScopeOr.push(
      { cluster: { $in: clusterRegexes } },
      { clusters: { $in: clusterRegexes } }
    );
  }

  return {
    $or: [
      { role: PREK_ROLES.RSO, nationalHead: nhId },
      {
        role: { $in: [PREK_ROLES.BM, PREK_ROLES.AOM, PREK_ROLES.FEEDBACK_TEAM] },
        $or: bmAomScopeOr,
      },
    ],
  };
};

/**
 * FR-1.1, FR-1.2, FR-1.5, FR-1.6: Pre-K User Login Controller
 * Individual role-based logins for ~94 users across the 5 roles:
 * Area Operations Manager (AOM), Business Manager (BM), Regional Safety Officer (RSO),
 * National Head, and Central (All-Activity Admin).
 * - Enforces account lockout after 5 failed login attempts (FR-1.6).
 * - Logs all login attempts to audit trail (FR-1.5).
 */
export const loginUser = async (req, res) => {
  let { username, password } = req.body;
  username = username?.trim();
  password = password?.trim();

  if (!username || !password) {
    return res.status(400).json({ success: false, message: "Username/email and password are required." });
  }

  try {
    const user = await User.findOne({
      $or: [
        { username: username.toLowerCase() },
        { email: username.toLowerCase() },
      ],
    });

    if (!user) {
      await recordAuditLog({
        req,
        username,
        action: "LOGIN_FAILED_UNKNOWN_USER",
        entityType: "Auth",
      });
      return res.status(400).json({ success: false, message: "Invalid credentials." });
    }

    // FR-1.6: Account Lockout Check
    if (user.isLocked) {
      if (user.lockUntil && user.lockUntil > new Date()) {
        const minutesLeft = Math.ceil((user.lockUntil.getTime() - Date.now()) / (60 * 1000));
        return res.status(403).json({
          success: false,
          message: `Account is locked due to multiple failed login attempts. Please try again in ${minutesLeft} minutes or reset your password. (FR-1.6)`,
        });
      } else if (user.lockUntil && user.lockUntil <= new Date()) {
        // Lock duration expired
        user.isLocked = false;
        user.failedLoginAttempts = 0;
        user.lockUntil = null;
        await user.save();
      } else {
        return res.status(403).json({
          success: false,
          message: "Account is locked. Please contact Central administrator or use password reset. (FR-1.6)",
        });
      }
    }

    // Soft-deleted check
    if (user.isDeleted) {
      return res.status(403).json({
        success: false,
        message: "This account has been deactivated or removed. Please contact your system administrator.",
      });
    }

    if (!user.isActive) {
      return res.status(403).json({
        success: false,
        message: "Your account is deactivated. Please contact the administrator.",
      });
    }

    const isMatch = await comparePassword(password, user.password);
    if (!isMatch) {
      user.failedLoginAttempts = (user.failedLoginAttempts || 0) + 1;
      const attemptsRemaining = Math.max(0, 5 - user.failedLoginAttempts);

      if (user.failedLoginAttempts >= 5) {
        user.isLocked = true;
        user.lockUntil = new Date(Date.now() + 30 * 60 * 1000); // 30-minute lockout
        await user.save();

        await recordAuditLog({
          req,
          userId: user._id,
          username: user.username,
          userRole: user.role,
          action: "ACCOUNT_LOCKED",
          entityType: "User",
          entityId: user._id,
          details: { reason: "5 consecutive failed login attempts reached" },
        });

        return res.status(403).json({
          success: false,
          message: "Account locked: 5 consecutive failed login attempts reached. Please reset password or contact Central administrator. (FR-1.6)",
        });
      }

      await user.save();

      await recordAuditLog({
        req,
        username: user.username,
        userRole: user.role,
        action: "LOGIN_FAILED",
        entityType: "Auth",
        details: { attemptsRemaining },
      });

      return res.status(400).json({
        success: false,
        message: `Incorrect password. ${attemptsRemaining} attempts remaining before account lockout.`,
      });
    }

    // Login successful: reset failed attempts
    user.failedLoginAttempts = 0;
    user.isLocked = false;
    user.lockUntil = null;
    user.lastLoginAt = new Date();
    await user.save();

    const isNationalHead = user.role === PREK_ROLES.NATIONAL_HEAD;
    const userZones = isNationalHead
      ? await resolveNationalHeadZones(user._id)
      : normalizeZonesList(user.zone, user.zones);
    const primaryZone = isNationalHead ? (userZones[0] || "") : (user.zone || userZones[0] || "");
    const userClusters = normalizeClustersList(user.cluster, user.clusters);
    const primaryCluster = user.cluster || userClusters[0] || "";

    const tokenPayload = {
      id: user._id,
      name: user.name,
      username: user.username,
      email: user.email,
      role: user.role,
      zone: primaryZone,
      zones: userZones,
      scopedToNationalHead: isNationalHead,
      cluster: primaryCluster,
      clusters: userClusters,
      centres: user.centres,
      permissions: user.permissions || [],
      loginAccess: true,
    };

    const secret = process.env.JWT_SECRET || "prek-default-secret-key-2026";
    const refreshSecret = process.env.REFRESH_TOKEN_SECRET || (secret + "_refresh_secret_2026");

    // 15-Minute Access Token
    const accessToken = jwt.sign(tokenPayload, secret, { expiresIn: "15m" });

    // 30-Day Refresh Token
    const refreshToken = jwt.sign(
      { id: user._id, username: user.username, role: user.role, type: "refresh" },
      refreshSecret,
      { expiresIn: "30d" }
    );

    // Persist refresh token in database
    user.refreshToken = refreshToken;
    user.refreshTokenExpiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    await user.save();

    authCache.set(user._id.toString(), tokenPayload);

    await recordAuditLog({
      req,
      userId: user._id,
      username: user.username,
      userRole: user.role,
      action: "LOGIN_SUCCESS",
      entityType: "Auth",
      details: { role: user.role, zone: primaryZone, zones: userZones },
    });

    // Set secure httpOnly cookie
    res.cookie("refreshToken", refreshToken, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      maxAge: 30 * 24 * 60 * 60 * 1000, // 30 days
    });

    return res.status(200).json({
      success: true,
      message: "Successful Login",
      accessToken,
      token: accessToken, // backward-compatible alias
      refreshToken,
      expiresIn: "15m",
      refreshExpiresIn: "30d",
      role: user.role,
      username: user.username,
      name: user.name,
      zone: primaryZone,
      zones: userZones,
      cluster: primaryCluster,
      clusters: userClusters,
      centres: user.centres,
      permissions: user.permissions || [],
    });
  } catch (error) {
    console.error("Login error:", error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

/**
 * FR-1.4: Unified Password Reset Controller
 * Single password reset endpoint for the entire system:
 * 1. Self-Service User: Requires `oldPassword` (or `oldPass`) and `newPassword` (or `newPass`).
 *    `username` is NOT required (identified via authenticated Bearer token).
 * 2. Central Administrator: Can reset any user's password using `userId` (or `username`) + `newPassword` without needing their old password.
 */
export const resetPassword = async (req, res) => {
  try {
    const oldPassword = req.body.oldPassword || req.body.oldPass || req.body.currentPassword;
    const newPassword = req.body.newPassword || req.body.newPass || req.body.password;
    const targetUserId = req.body.userId || req.body.id;
    const targetUsername = req.body.username || req.body.email;

    if (!newPassword) {
      return res.status(400).json({
        success: false,
        message: "newPassword (or newPass) is required.",
        missingFields: ["newPassword"],
      });
    }

    // Determine requester identity from middleware or Authorization header
    let requesterId = req.user?.id || req.user?._id;
    let requesterRole = req.user?.role;

    if (!requesterId && req.headers?.authorization?.startsWith("Bearer ")) {
      try {
        const token = req.headers.authorization.split(" ")[1];
        const secret = process.env.JWT_SECRET || "prek-default-secret-key-2026";
        const decoded = jwt.verify(token, secret);
        requesterId = decoded.id;
        requesterRole = decoded.role;
      } catch (tokenErr) {
        // Token verify fallback
      }
    }

    const isCentralRequester = normalizePrekRole(requesterRole) === PREK_ROLES.CENTRAL || requesterRole === "superAdmin";
    let isCentralAdmin = isCentralRequester;
    // Non-Central users granted users.reset_password can also reset others' passwords
    if (!isCentralRequester && requesterId && (targetUserId || targetUsername)) {
      const requesterDoc = await User.findOne({ _id: requesterId, isActive: true, isDeleted: { $ne: true } })
        .select("permissions")
        .lean();
      isCentralAdmin = hasGrantedPermission(requesterDoc, PERMISSIONS.USERS_RESET_PASSWORD);
    }

    // Find the target user
    let user;
    if (isCentralAdmin && (targetUserId || targetUsername)) {
      if (targetUserId) {
        user = await User.findById(targetUserId);
      } else {
        user = await User.findOne({
          $or: [
            { username: targetUsername.toLowerCase().trim() },
            { email: targetUsername.toLowerCase().trim() },
          ],
        });
      }
    } else if (requesterId) {
      // Authenticated user resetting their own password
      user = await User.findById(requesterId);
    } else if (targetUserId) {
      user = await User.findById(targetUserId);
    } else if (targetUsername) {
      user = await User.findOne({
        $or: [
          { username: targetUsername.toLowerCase().trim() },
          { email: targetUsername.toLowerCase().trim() },
        ],
      });
    } else {
      return res.status(400).json({
        success: false,
        message: "Authentication token or user identifier is required to reset password.",
      });
    }

    if (!user) {
      return res.status(404).json({ success: false, message: "User account not found." });
    }

    const isSelf = requesterId && requesterId.toString() === user._id.toString();

    if (!isSelf && isCentralAdmin && !isCentralRequester && isCentralUser(user)) {
      return res.status(403).json({
        success: false,
        message: "Access denied: Only Central administrators can manage Central accounts.",
      });
    }

    // When resetting own password (or non-Central admin), oldPassword verification is mandatory
    if (!isCentralAdmin || isSelf) {
      if (!oldPassword) {
        return res.status(400).json({
          success: false,
          message: "oldPassword (or oldPass) is required.",
          missingFields: ["oldPassword"],
        });
      }

      const isMatch = comparePassword(String(oldPassword).trim(), user.password);
      if (!isMatch) {
        return res.status(400).json({
          success: false,
          message: "Incorrect old password. Please enter your valid current password.",
        });
      }

      if (String(oldPassword).trim() === String(newPassword).trim()) {
        return res.status(400).json({
          success: false,
          message: "New password cannot be the same as the old password.",
        });
      }
    }

    user.password = encrypt(String(newPassword).trim());
    user.isLocked = false;
    user.failedLoginAttempts = 0;
    user.lockUntil = null;
    await user.save();

    if (authCache && authCache.del) {
      authCache.del(user._id.toString());
    }

    await recordAuditLog({
      req,
      userId: user._id,
      username: user.username,
      userRole: user.role,
      action: isCentralAdmin && !isSelf ? "PASSWORD_RESET_BY_ADMIN" : "PASSWORD_RESET",
      entityType: "User",
      entityId: user._id,
      details: { targetUsername: user.username, method: isSelf ? "self-reset" : "admin-reset" },
    });

    return res.status(200).json({
      success: true,
      message: `Password for ${user.username} has been reset successfully.`,
    });
  } catch (err) {
    if (err.code === 11000) {
      const dupField = Object.keys(err.keyPattern || {})[0] || "field";
      return res.status(400).json({
        success: false,
        message: `Duplicate ${dupField}: this ${dupField} already exists in the database.`,
      });
    }
    return res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * Refresh Access Token Controller
 * - Validates refresh token (valid for 30 days)
 * - Returns a new 15-minute access token
 * - After 30 days, refresh token expires and user must re-authenticate
 */
export const refreshTokenHandler = async (req, res) => {
  try {
    const rawRefreshToken =
      req.body.refreshToken ||
      req.cookies?.refreshToken ||
      req.headers["x-refresh-token"];

    if (!rawRefreshToken) {
      return res.status(401).json({
        success: false,
        message: "Refresh token is required.",
      });
    }

    const secret = process.env.JWT_SECRET || "prek-default-secret-key-2026";
    const refreshSecret = process.env.REFRESH_TOKEN_SECRET || (secret + "_refresh_secret_2026");

    let decoded;
    try {
      decoded = jwt.verify(rawRefreshToken, refreshSecret);
    } catch (err) {
      if (err.name === "TokenExpiredError") {
        return res.status(401).json({
          success: false,
          message: "Refresh token has expired (30 days limit). Please log in again.",
          code: "REFRESH_TOKEN_EXPIRED",
        });
      }
      return res.status(401).json({
        success: false,
        message: "Invalid refresh token. Please log in again.",
      });
    }

    const user = await User.findById(decoded.id);
    if (!user || !user.isActive || user.isLocked) {
      return res.status(403).json({
        success: false,
        message: "User account is inactive, locked, or not found.",
      });
    }

    if (user.refreshToken !== rawRefreshToken) {
      return res.status(403).json({
        success: false,
        message: "Refresh token has been revoked or replaced. Please log in again.",
      });
    }

    const isNationalHead = user.role === PREK_ROLES.NATIONAL_HEAD;
    const userZones = isNationalHead
      ? await resolveNationalHeadZones(user._id)
      : normalizeZonesList(user.zone, user.zones);
    const primaryZone = isNationalHead ? (userZones[0] || "") : (user.zone || userZones[0] || "");
    const userClusters = normalizeClustersList(user.cluster, user.clusters);
    const primaryCluster = user.cluster || userClusters[0] || "";

    const tokenPayload = {
      id: user._id,
      name: user.name,
      username: user.username,
      email: user.email,
      role: user.role,
      zone: primaryZone,
      zones: userZones,
      scopedToNationalHead: isNationalHead,
      cluster: primaryCluster,
      clusters: userClusters,
      centres: user.centres,
      permissions: user.permissions || [],
      loginAccess: true,
    };

    // Issue new 15-minute access token
    const newAccessToken = jwt.sign(tokenPayload, secret, { expiresIn: "15m" });
    authCache.set(user._id.toString(), tokenPayload);

    return res.status(200).json({
      success: true,
      message: "Access token refreshed successfully.",
      accessToken: newAccessToken,
      token: newAccessToken,
      expiresIn: "15m",
      refreshToken: user.refreshToken,
    });
  } catch (error) {
    console.error("Refresh token error:", error);
    return res.status(500).json({
      success: false,
      message: "Server error while refreshing token.",
    });
  }
};

/**
 * User Logout Controller
 * - Revokes stored refresh token in DB and clears cookie
 */
export const logoutUser = async (req, res) => {
  try {
    const rawRefreshToken =
      req.body.refreshToken ||
      req.cookies?.refreshToken ||
      req.headers["x-refresh-token"];

    if (rawRefreshToken) {
      const secret = process.env.JWT_SECRET || "prek-default-secret-key-2026";
      const refreshSecret = process.env.REFRESH_TOKEN_SECRET || (secret + "_refresh_secret_2026");
      try {
        const decoded = jwt.verify(rawRefreshToken, refreshSecret);
        await User.findByIdAndUpdate(decoded.id, {
          refreshToken: null,
          refreshTokenExpiresAt: null,
        });
        authCache.del(decoded.id);
      } catch (e) {
        // Continue clearing cookie even if token decode fails
      }
    }

    res.clearCookie("refreshToken");
    return res.status(200).json({
      success: true,
      message: "Logged out successfully.",
    });
  } catch (err) {
    if (err.code === 11000) {
      const dupField = Object.keys(err.keyPattern || {})[0] || "field";
      return res.status(400).json({
        success: false,
        message: `Duplicate ${dupField}: this ${dupField} already exists in the database.`,
      });
    }
    return res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * FR-1.4: Pre-K User Provisioning (Central Admin Only)
 * Pure BRD v1.1 Scalable Architecture:
 * - 5 Roles: AOM, BM, RSO, National Head, Central
 * - Explicit field validation with exact missing field feedback
 * - Role-scoped hierarchy validation (Zone for RSO/BM/AOM, Cluster for BM, Centres for AOM)
 * - Strict 1-AOM-per-centre allocation conflict check (FR-1.3)
 */
export const createUser = async (req, res) => {
  try {
    if (!canPerform(req.user, PERMISSIONS.USERS_CREATE)) {
      return res.status(403).json({
        success: false,
        message: "Only Central (All-Activity Admin) or users granted 'users.create' can create user accounts (FR-1.4).",
      });
    }

    const {
      name,
      username,
      email,
      phone,
      mobileNo,
      password,
      role,
      zone,
      zones,
      nationalHead,
      nationalHeadId,
      cluster,
      clusters,
      centres,
      permissions,
    } = req.body;

    // 1. Explicit Missing Field Validation
    const missingFields = [];
    if (!name || typeof name !== "string" || !name.trim()) missingFields.push("name");
    if (!username || typeof username !== "string" || !username.trim()) missingFields.push("username");
    if (!email || typeof email !== "string" || !email.trim()) missingFields.push("email");
    const contactNumber = phone !== undefined && phone !== null ? phone : mobileNo;
    if (contactNumber === undefined || contactNumber === null || !String(contactNumber).trim()) {
      missingFields.push("phone");
    }
    if (!password || typeof password !== "string" || !password.trim()) missingFields.push("password");
    if (!role || typeof role !== "string" || !role.trim()) missingFields.push("role");

    if (missingFields.length > 0) {
      return res.status(400).json({
        success: false,
        message: `Missing required field${missingFields.length > 1 ? "s" : ""}: ${missingFields.join(", ")}.`,
        missingFields,
      });
    }

    // 2. Canonical Pre-K Role Normalization & Validation
    const normalizedRole = normalizePrekRole(role);
    if (!normalizedRole) {
      return res.status(400).json({
        success: false,
        message: `Invalid role: '${role}'. Allowed Pre-K roles are: AOM, BM, RSO, National Head, Central, Feedback Team.`,
      });
    }

    // Delegated creators can never create Central accounts
    if (normalizedRole === PREK_ROLES.CENTRAL && !isCentralUser(req.user)) {
      return res.status(403).json({
        success: false,
        message: "Access denied: Only Central administrators can create Central accounts.",
      });
    }

    // Optional initial permission grants (Central only)
    let initialPermissions = [];
    if (permissions !== undefined) {
      if (!isCentralUser(req.user)) {
        return res.status(403).json({
          success: false,
          message: "Only Central administrators can grant permissions.",
        });
      }
      const sanitized = sanitizePermissions(permissions);
      if (sanitized.error) {
        return res.status(400).json({ success: false, message: sanitized.error, invalid: sanitized.invalid });
      }
      initialPermissions = normalizedRole === PREK_ROLES.CENTRAL ? [] : sanitized.permissions;
    }

    // 3. BRD v1.1 Hierarchy Scoping Validations
    const assignedZones = normalizeZonesList(zone, zones);
    const cleanZone = assignedZones[0] || "";
    const assignedClusters = normalizeClustersList(cluster, clusters);
    const cleanCluster = assignedClusters[0] || "";
    const assignedCentres = Array.isArray(centres)
      ? centres.map((c) => String(c).trim()).filter(Boolean)
      : centres && typeof centres === "string" && centres.trim()
      ? [centres.trim()]
      : [];

    if (normalizedRole === PREK_ROLES.AOM) {
      if (!cleanZone) {
        return res.status(400).json({
          success: false,
          message: "Zone is required for AOM role (e.g. West, North, South, East, Central).",
        });
      }
      if (assignedCentres.length === 0) {
        return res.status(400).json({
          success: false,
          message: "Centres are required for AOM role (must assign at least 1 pre-K centre).",
        });
      }

      // 1-AOM-per-centre mutual exclusivity rule (FR-1.3)
      const conflictingUsers = await User.find({
        role: PREK_ROLES.AOM,
        isActive: true,
        isDeleted: { $ne: true },
        centres: { $in: assignedCentres },
      }).select("name username centres");

      if (conflictingUsers.length > 0) {
        const conflicts = [];
        conflictingUsers.forEach((u) => {
          const overlap = u.centres.filter((c) => assignedCentres.includes(c));
          conflicts.push(`${u.name} (@${u.username}) already manages: ${overlap.join(", ")}`);
        });
        return res.status(400).json({
          success: false,
          message: `Centre allocation conflict: A single centre cannot have multiple AOMs. Conflicting assignments: ${conflicts.join("; ")}`,
          conflicts,
        });
      }
    } else if (normalizedRole === PREK_ROLES.FEEDBACK_TEAM) {
      // Feedback Team: scoped to assigned centre(s); any number of members per centre (no exclusivity)
      if (!cleanZone) {
        return res.status(400).json({
          success: false,
          message: "Zone is required for Feedback Team role (e.g. West, North, South, East, Central).",
        });
      }
      if (assignedCentres.length === 0) {
        return res.status(400).json({
          success: false,
          message: "Centres are required for Feedback Team role (must assign at least 1 pre-K centre).",
        });
      }
    } else if (normalizedRole === PREK_ROLES.BM) {
      if (!cleanZone) {
        return res.status(400).json({
          success: false,
          message: "Zone is required for BM role (e.g. West, North, South, East, Central).",
        });
      }
      if (assignedClusters.length === 0) {
        return res.status(400).json({
          success: false,
          message: "At least one cluster is required for BM role (e.g. Mumbai Cluster, Pune Cluster, Delhi Cluster).",
        });
      }

      // Check if another active BM already manages any of these clusters; require explicit confirmation to proceed
      if (!isClusterOverlapConfirmed(req.body)) {
        const conflict = await findBmClusterConflicts(assignedClusters);
        if (conflict) {
          return res.status(409).json({
            success: false,
            requiresConfirmation: true,
            conflictType: "CLUSTER_HAS_EXISTING_BM",
            message: conflict.message,
            overlappingClusters: conflict.overlappingClusters,
            conflictingBM: conflict.conflictingBM,
            conflictingBMs: conflict.conflictingBMs,
          });
        }
      }
    }

    let assignedNationalHeadId = null;
    let assignedNationalHeadUser = null;
    if (normalizedRole === PREK_ROLES.RSO) {
      if (assignedZones.length === 0) {
        return res.status(400).json({
          success: false,
          message: "At least one zone is required for RSO role (e.g. West, North, South, East, Central).",
        });
      }
      const nhInput = nationalHead !== undefined ? nationalHead : nationalHeadId;
      if (nhInput === undefined || nhInput === null || String(nhInput).trim() === "") {
        return res.status(400).json({
          success: false,
          message: "National Head is required for RSO role.",
        });
      }
      const resolved = await resolveNationalHeadRef(nhInput);
      if (resolved.error) {
        return res.status(400).json({ success: false, message: resolved.error });
      }
      assignedNationalHeadId = resolved.nationalHeadId;
      assignedNationalHeadUser = resolved.nationalHeadUser;
    }

    // 4. Duplicate Username and Email Checks with Specific Error Feedback (active accounts)
    const cleanUsername = username.toLowerCase().trim();
    const cleanEmail = email.toLowerCase().trim();

    const existingUsername = await User.findOne({ username: cleanUsername, isDeleted: { $ne: true } });
    if (existingUsername) {
      return res.status(400).json({
        success: false,
        message: `Username '@${cleanUsername}' is already taken. Please choose a different username.`,
      });
    }

    const existingEmail = await User.findOne({ email: cleanEmail, isDeleted: { $ne: true } });
    if (existingEmail) {
      return res.status(400).json({
        success: false,
        message: `Email '${cleanEmail}' is already registered. Please use a different email address.`,
      });
    }

    // Check if previously soft-deleted user exists with this username or email -> prompt restore
    const deletedUser = await User.findOne({
      $or: [
        { originalUsername: cleanUsername },
        { originalEmail: cleanEmail },
        { username: cleanUsername },
        { email: cleanEmail },
      ],
      isDeleted: true,
    });

    if (deletedUser) {
      const origUser = deletedUser.originalUsername || cleanUsername;
      return res.status(409).json({
        success: false,
        canRestore: true,
        conflictType: "ALREADY_EXISTS_DELETED",
        message: `User '@${origUser}' (${deletedUser.role}) already exists in the system but was previously deleted (in trash). You can restore this account using PUT /api/users/${deletedUser._id}/restore instead of creating a duplicate.`,
        existingId: deletedUser._id,
        deletedUser: {
          id: deletedUser._id,
          name: deletedUser.name,
          username: origUser,
          email: deletedUser.originalEmail || cleanEmail,
          role: deletedUser.role,
          deletedAt: deletedUser.deletedAt,
        },
      });
    }

    const persistedZones =
      normalizedRole === PREK_ROLES.RSO
        ? assignedZones
        : cleanZone
        ? [cleanZone]
        : [];

    const persistedClusters =
      normalizedRole === PREK_ROLES.BM
        ? assignedClusters
        : cleanCluster
        ? [cleanCluster]
        : [];

    // 5. Create New User Document
    const newUser = new User({
      name: name.trim(),
      username: cleanUsername,
      email: cleanEmail,
      phone: String(contactNumber).trim(),
      password: encrypt(password.trim()),
      role: normalizedRole,
      zone: cleanZone || undefined,
      zones: persistedZones,
      nationalHead: normalizedRole === PREK_ROLES.RSO ? assignedNationalHeadId : null,
      cluster: cleanCluster || undefined,
      clusters: persistedClusters,
      centres: assignedCentres,
      permissions: initialPermissions,
      permissionsUpdatedAt: initialPermissions.length > 0 ? new Date() : null,
      permissionsUpdatedBy: initialPermissions.length > 0 ? req.user?.id || null : null,
      isActive: true,
    });

    await newUser.save();
    if (assignedNationalHeadId) {
      invalidateAuthCacheIds(assignedNationalHeadId);
    }

    await recordAuditLog({
      req,
      action: "USER_CREATED",
      entityType: "User",
      entityId: newUser._id,
      details: {
        createdUsername: newUser.username,
        createdRole: newUser.role,
        zone: newUser.zone,
        zones: newUser.zones,
        nationalHead: newUser.nationalHead || null,
        cluster: newUser.cluster,
        permissions: newUser.permissions || [],
      },
    });

    return res.status(201).json({
      success: true,
      message: `User ${newUser.username} (${newUser.role}) provisioned successfully.`,
      data: {
        id: newUser._id,
        name: newUser.name,
        username: newUser.username,
        email: newUser.email,
        phone: newUser.phone || "",
        role: newUser.role,
        zone: newUser.zone || "",
        zones: newUser.zones || [],
        nationalHead: assignedNationalHeadUser
          ? {
              id: assignedNationalHeadUser._id,
              name: assignedNationalHeadUser.name,
              username: assignedNationalHeadUser.username,
              email: assignedNationalHeadUser.email,
            }
          : null,
        cluster: newUser.cluster || "",
        clusters: newUser.clusters || [],
        centres: newUser.centres || [],
        permissions: newUser.permissions || [],
        isActive: newUser.isActive,
        password: password.trim(),
      },
    });
  } catch (err) {
    if (err.code === 11000) {
      const dupField = Object.keys(err.keyPattern || {})[0] || "field";
      return res.status(400).json({
        success: false,
        message: `Duplicate ${dupField}: this ${dupField} already exists in the database.`,
      });
    }
    return res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * FR-1.4: Bulk Import RSOs (Central Admin Only)
 * Accepts either:
 * - Multipart Excel/CSV file (`file` field: .xlsx, .xls, .csv)
 * - JSON body (`rows`, `rsoList`, `data`, or raw array)
 *
 * Expected fields / columns:
 * - Zone (comma-separated or array)
 * - Regional Safety Officer (RSO) (name)
 * - National Head (ID, name, username, or email)
 * - Email
 * - Username
 * - Password
 * - Mobile No
 */
export const bulkImportRSO = async (req, res) => {
  try {
    const requesterRole = normalizePrekRole(req.user?.role);
    if (!canPerform(req.user, PERMISSIONS.USERS_BULK_IMPORT)) {
      return res.status(403).json({
        success: false,
        message: "Only Central (All-Activity Admin) can bulk import RSO accounts (or users granted 'users.bulk_import').",
      });
    }

    const { rows: rawRows, isFile, error: extractError } = extractBulkRows(req, [
      "rows",
      "rsoList",
      "data",
    ]);
    if (extractError) {
      return res.status(400).json({ success: false, message: extractError });
    }

    if (!Array.isArray(rawRows) || rawRows.length === 0) {
      return res.status(400).json({
        success: false,
        message: "No RSO rows found to import.",
      });
    }

    // Preload active National Heads for fast lookup by ID, name, username, or email
    const activeNationalHeads = await User.find({
      role: PREK_ROLES.NATIONAL_HEAD,
      isActive: true,
      isDeleted: { $ne: true },
    })
      .select("name username email")
      .lean();

    const nhById = new Map();
    const nhByKey = new Map();
    for (const nh of activeNationalHeads) {
      nhById.set(nh._id.toString(), nh);
      if (nh.username) nhByKey.set(nh.username.toLowerCase().trim(), nh);
      if (nh.email) nhByKey.set(nh.email.toLowerCase().trim(), nh);
      if (nh.name) nhByKey.set(nh.name.toLowerCase().trim(), nh);
    }

    // Preload existing usernames and emails to detect conflicts cleanly
    const existingUsers = await User.find({})
      .select("username email originalUsername originalEmail isDeleted")
      .lean();

    const activeUsernames = new Set();
    const activeEmails = new Set();
    const deletedUsernames = new Set();
    const deletedEmails = new Set();

    for (const u of existingUsers) {
      if (u.isDeleted) {
        if (u.username) deletedUsernames.add(u.username.toLowerCase());
        if (u.originalUsername) deletedUsernames.add(u.originalUsername.toLowerCase());
        if (u.email) deletedEmails.add(u.email.toLowerCase());
        if (u.originalEmail) deletedEmails.add(u.originalEmail.toLowerCase());
      } else {
        if (u.username) activeUsernames.add(u.username.toLowerCase());
        if (u.email) activeEmails.add(u.email.toLowerCase());
      }
    }

    const allowClusterOverlap = isClusterOverlapConfirmed(req.body);
    const created = [];
    const failed = [];
    const affectedNhIds = new Set();

    for (let i = 0; i < rawRows.length; i++) {
      const rowNum = isFile ? i + 2 : i + 1;
      const norm = normalizeRowKeys(rawRows[i]);

      const rawZone = pickRowField(norm, ["zone", "zones"]);
      const rawName = pickRowField(norm, [
        "regional safety officer (rso)",
        "regional safety officer",
        "rso name",
        "rso",
        "name",
      ]);
      const rawNationalHead = pickRowField(norm, [
        "national head",
        "national head name",
        "nationalhead",
        "nationalheadid",
        "national_head",
      ]);
      const rawEmail = pickRowField(norm, ["email", "email id", "email address"]);
      const rawUsername = pickRowField(norm, ["username", "user name"]);
      const rawPassword = pickRowField(norm, ["password", "pass"]);
      const rawMobile = pickRowField(norm, [
        "mobile no",
        "mobile no.",
        "mobile",
        "phone",
        "mobileno",
        "mobile_no",
        "contact no",
      ]);

      const parsedZones = normalizeZonesList(
        Array.isArray(rawZone) ? rawZone : String(rawZone || "").replace(/;/g, ","),
        undefined
      );
      const cleanName = rawName !== undefined ? String(rawName).trim() : "";
      const cleanNhInput = rawNationalHead !== undefined ? String(rawNationalHead).trim() : "";
      const cleanEmail = rawEmail !== undefined ? String(rawEmail).trim().toLowerCase() : "";
      const cleanUsername = rawUsername !== undefined ? String(rawUsername).trim().toLowerCase() : "";
      const cleanPassword = rawPassword !== undefined ? String(rawPassword).trim() : "";
      const cleanMobile = rawMobile !== undefined ? String(rawMobile).trim() : "";

      const missingFields = [];
      if (parsedZones.length === 0) missingFields.push("Zone");
      if (!cleanName) missingFields.push("Regional Safety Officer (RSO)");
      if (!cleanNhInput) missingFields.push("National Head");
      if (!cleanEmail) missingFields.push("Email");
      if (!cleanUsername) missingFields.push("Username");
      if (!cleanPassword) missingFields.push("Password");
      if (!cleanMobile) missingFields.push("Mobile No");

      if (missingFields.length > 0) {
        failed.push({
          row: rowNum,
          username: cleanUsername || "",
          email: cleanEmail || "",
          reason: `Missing required field(s): ${missingFields.join(", ")}.`,
        });
        continue;
      }

      // Resolve National Head by ID, username, email, or name
      let matchedNh = null;
      if (mongoose.Types.ObjectId.isValid(cleanNhInput)) {
        matchedNh = nhById.get(cleanNhInput) || null;
      }
      if (!matchedNh) {
        matchedNh = nhByKey.get(cleanNhInput.toLowerCase()) || null;
      }

      if (!matchedNh) {
        failed.push({
          row: rowNum,
          username: cleanUsername,
          email: cleanEmail,
          reason: `Active National Head not found for '${cleanNhInput}'.`,
        });
        continue;
      }

      if (activeUsernames.has(cleanUsername)) {
        failed.push({
          row: rowNum,
          username: cleanUsername,
          email: cleanEmail,
          reason: `Username '@${cleanUsername}' is already taken.`,
        });
        continue;
      }

      if (activeEmails.has(cleanEmail)) {
        failed.push({
          row: rowNum,
          username: cleanUsername,
          email: cleanEmail,
          reason: `Email '${cleanEmail}' is already registered.`,
        });
        continue;
      }

      if (deletedUsernames.has(cleanUsername) || deletedEmails.has(cleanEmail)) {
        failed.push({
          row: rowNum,
          username: cleanUsername,
          email: cleanEmail,
          reason: `Username or email belongs to a soft-deleted account (restore it instead).`,
        });
        continue;
      }

      try {
        const newUser = new User({
          name: cleanName,
          username: cleanUsername,
          email: cleanEmail,
          phone: cleanMobile,
          password: encrypt(cleanPassword),
          role: PREK_ROLES.RSO,
          zone: parsedZones[0],
          zones: parsedZones,
          nationalHead: matchedNh._id,
          centres: [],
          isActive: true,
        });

        await newUser.save();

        activeUsernames.add(cleanUsername);
        activeEmails.add(cleanEmail);
        affectedNhIds.add(matchedNh._id.toString());

        created.push({
          row: rowNum,
          id: newUser._id,
          name: newUser.name,
          username: newUser.username,
          email: newUser.email,
          phone: newUser.phone,
          role: newUser.role,
          zone: newUser.zone,
          zones: newUser.zones,
          nationalHead: {
            id: matchedNh._id,
            name: matchedNh.name,
            username: matchedNh.username,
            email: matchedNh.email,
          },
          isActive: newUser.isActive,
        });
      } catch (rowErr) {
        failed.push({
          row: rowNum,
          username: cleanUsername,
          email: cleanEmail,
          reason: rowErr.message || "Failed to create RSO.",
        });
      }
    }

    if (affectedNhIds.size > 0) {
      invalidateAuthCacheIds(...Array.from(affectedNhIds));
    }

    await recordAuditLog({
      req,
      action: "USER_BULK_IMPORT_RSO",
      entityType: "User",
      details: {
        totalRows: rawRows.length,
        createdCount: created.length,
        failedCount: failed.length,
      },
    });

    const statusCode = created.length === 0 && failed.length > 0 ? 400 : 201;
    return res.status(statusCode).json({
      success: created.length > 0,
      message: `Bulk RSO import completed: ${created.length} created, ${failed.length} failed.`,
      summary: {
        totalRows: rawRows.length,
        createdCount: created.length,
        failedCount: failed.length,
      },
      created,
      failed,
    });
  } catch (err) {
    console.error("BULK IMPORT RSO ERROR:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * FR-1.4: Bulk Import Business Managers (BM) (Central Admin Only)
 * Accepts either:
 * - Multipart Excel/CSV file (`file` field: .xlsx, .xls, .csv)
 * - JSON body (`rows`, `bmList`, `data`, or raw array)
 *
 * Expected fields / columns:
 * - Zone (required)
 * - Cluster (required; enforces 1-BM-per-cluster exclusivity)
 * - Name / Business Manager (BM) (required)
 * - Email (required)
 * - Username (required)
 * - Password (required)
 * - Mobile No (required)
 */
export const bulkImportBM = async (req, res) => {
  try {
    const requesterRole = normalizePrekRole(req.user?.role);
    if (!canPerform(req.user, PERMISSIONS.USERS_BULK_IMPORT)) {
      return res.status(403).json({
        success: false,
        message: "Only Central (All-Activity Admin) can bulk import Business Manager (BM) accounts (or users granted 'users.bulk_import').",
      });
    }

    const { rows: rawRows, isFile, error: extractError } = extractBulkRows(req, [
      "rows",
      "bmList",
      "data",
    ]);
    if (extractError) {
      return res.status(400).json({ success: false, message: extractError });
    }
    if (!Array.isArray(rawRows) || rawRows.length === 0) {
      return res.status(400).json({
        success: false,
        message: "No BM rows found to import.",
      });
    }

    const existingUsers = await User.find({})
      .select("username email originalUsername originalEmail role cluster clusters isActive isDeleted")
      .lean();

    const activeUsernames = new Set();
    const activeEmails = new Set();
    const deletedUsernames = new Set();
    const deletedEmails = new Set();
    const activeBmClusters = new Map(); // lowerCluster -> "username"

    for (const u of existingUsers) {
      if (u.isDeleted) {
        if (u.username) deletedUsernames.add(u.username.toLowerCase());
        if (u.originalUsername) deletedUsernames.add(u.originalUsername.toLowerCase());
        if (u.email) deletedEmails.add(u.email.toLowerCase());
        if (u.originalEmail) deletedEmails.add(u.originalEmail.toLowerCase());
      } else {
        if (u.username) activeUsernames.add(u.username.toLowerCase());
        if (u.email) activeEmails.add(u.email.toLowerCase());
        if (u.role === PREK_ROLES.BM && u.isActive) {
          normalizeClustersList(u.cluster, u.clusters).forEach((c) => {
            activeBmClusters.set(c.toLowerCase(), `${u.username}`);
          });
        }
      }
    }

    const allowClusterOverlap = isClusterOverlapConfirmed(req.body);
    const created = [];
    const failed = [];

    for (let i = 0; i < rawRows.length; i++) {
      const rowNum = isFile ? i + 2 : i + 1;
      const norm = normalizeRowKeys(rawRows[i]);

      const rawZone = pickRowField(norm, ["zone", "zone name", "zonename"]);
      const rawCluster = pickRowField(norm, ["cluster", "clusters", "cluster name", "clustername"]);
      const rawName = pickRowField(norm, [
        "business manager (bm)",
        "business manager",
        "bm name",
        "bm",
        "name",
      ]);
      const rawEmail = pickRowField(norm, ["email", "email id", "email address"]);
      const rawUsername = pickRowField(norm, ["username", "user name"]);
      const rawPassword = pickRowField(norm, ["password", "pass"]);
      const rawMobile = pickRowField(norm, [
        "mobile no",
        "mobile no.",
        "mobile",
        "phone",
        "mobileno",
        "mobile_no",
        "contact no",
      ]);

      const cleanZone = rawZone !== undefined ? String(rawZone).trim() : "";
      const parsedClusters = normalizeClustersList(rawCluster, undefined);
      const cleanCluster = parsedClusters[0] || "";
      const cleanName = rawName !== undefined ? String(rawName).trim() : "";
      const cleanEmail = rawEmail !== undefined ? String(rawEmail).trim().toLowerCase() : "";
      const cleanUsername = rawUsername !== undefined ? String(rawUsername).trim().toLowerCase() : "";
      const cleanPassword = rawPassword !== undefined ? String(rawPassword).trim() : "";
      const cleanMobile = rawMobile !== undefined ? String(rawMobile).trim() : "";

      const missingFields = [];
      if (!cleanZone) missingFields.push("Zone");
      if (parsedClusters.length === 0) missingFields.push("Cluster");
      if (!cleanName) missingFields.push("Business Manager (BM)");
      if (!cleanEmail) missingFields.push("Email");
      if (!cleanUsername) missingFields.push("Username");
      if (!cleanPassword) missingFields.push("Password");
      if (!cleanMobile) missingFields.push("Mobile No");

      if (missingFields.length > 0) {
        failed.push({
          row: rowNum,
          username: cleanUsername || "",
          email: cleanEmail || "",
          cluster: parsedClusters.join(", "),
          reason: `Missing required field(s): ${missingFields.join(", ")}.`,
        });
        continue;
      }

      const conflictingCluster = !allowClusterOverlap
        ? parsedClusters.find((c) => activeBmClusters.has(c.toLowerCase()))
        : null;
      if (conflictingCluster) {
        failed.push({
          row: rowNum,
          username: cleanUsername,
          email: cleanEmail,
          cluster: parsedClusters.join(", "),
          requiresConfirmation: true,
          reason: `Cluster '${conflictingCluster}' is already managed by BM @${activeBmClusters.get(conflictingCluster.toLowerCase())}. Confirm overlap (confirmClusterOverlap=true) to also assign this BM.`,
        });
        continue;
      }

      if (activeUsernames.has(cleanUsername)) {
        failed.push({
          row: rowNum,
          username: cleanUsername,
          email: cleanEmail,
          cluster: parsedClusters.join(", "),
          reason: `Username '@${cleanUsername}' is already taken.`,
        });
        continue;
      }

      if (activeEmails.has(cleanEmail)) {
        failed.push({
          row: rowNum,
          username: cleanUsername,
          email: cleanEmail,
          cluster: parsedClusters.join(", "),
          reason: `Email '${cleanEmail}' is already registered.`,
        });
        continue;
      }

      if (deletedUsernames.has(cleanUsername) || deletedEmails.has(cleanEmail)) {
        failed.push({
          row: rowNum,
          username: cleanUsername,
          email: cleanEmail,
          cluster: parsedClusters.join(", "),
          reason: "Username or email belongs to a soft-deleted account (restore it instead).",
        });
        continue;
      }

      try {
        const newUser = new User({
          name: cleanName,
          username: cleanUsername,
          email: cleanEmail,
          phone: cleanMobile,
          password: encrypt(cleanPassword),
          role: PREK_ROLES.BM,
          zone: cleanZone,
          zones: [cleanZone],
          cluster: cleanCluster,
          clusters: parsedClusters,
          centres: [],
          isActive: true,
        });

        await newUser.save();

        activeUsernames.add(cleanUsername);
        activeEmails.add(cleanEmail);
        parsedClusters.forEach((c) => activeBmClusters.set(c.toLowerCase(), cleanUsername));

        created.push({
          row: rowNum,
          id: newUser._id,
          name: newUser.name,
          username: newUser.username,
          email: newUser.email,
          phone: newUser.phone,
          role: newUser.role,
          zone: newUser.zone,
          zones: newUser.zones,
          cluster: newUser.cluster,
          clusters: newUser.clusters,
          centres: newUser.centres,
          isActive: newUser.isActive,
        });
      } catch (rowErr) {
        failed.push({
          row: rowNum,
          username: cleanUsername,
          email: cleanEmail,
          cluster: parsedClusters.join(", "),
          reason: rowErr.message || "Failed to create BM.",
        });
      }
    }

    await recordAuditLog({
      req,
      action: "USER_BULK_IMPORT_BM",
      entityType: "User",
      details: {
        totalRows: rawRows.length,
        createdCount: created.length,
        failedCount: failed.length,
      },
    });

    const statusCode = created.length === 0 && failed.length > 0 ? 400 : 201;
    return res.status(statusCode).json({
      success: created.length > 0,
      message: `Bulk BM import completed: ${created.length} created, ${failed.length} failed.`,
      summary: {
        totalRows: rawRows.length,
        createdCount: created.length,
        failedCount: failed.length,
      },
      created,
      failed,
    });
  } catch (err) {
    console.error("BULK IMPORT BM ERROR:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

// POST /api/users/bulk-import-aom - Bulk Import AOMs via Excel/CSV or JSON (Central Admin Only)
export const bulkImportAOM = async (req, res) => {
  try {
    if (!canPerform(req.user, PERMISSIONS.USERS_BULK_IMPORT)) {
      return res.status(403).json({
        success: false,
        message: "Only Central (All-Activity Admin) can bulk import Area Operations Manager (AOM) accounts (or users granted 'users.bulk_import').",
      });
    }

    const { rows: rawRows, isFile, error: extractError } = extractBulkRows(req, [
      "rows",
      "aomList",
      "data",
    ]);
    if (extractError) {
      return res.status(400).json({ success: false, message: extractError });
    }
    if (!Array.isArray(rawRows) || rawRows.length === 0) {
      return res.status(400).json({
        success: false,
        message: "No AOM rows found to import.",
      });
    }

    const existingUsers = await User.find({})
      .select("username email originalUsername originalEmail role centres isActive isDeleted")
      .lean();

    const activeUsernames = new Set();
    const activeEmails = new Set();
    const deletedUsernames = new Set();
    const deletedEmails = new Set();
    const activeAomCentres = new Map(); // lowerCentre -> username

    for (const u of existingUsers) {
      if (u.isDeleted) {
        if (u.username) deletedUsernames.add(u.username.toLowerCase());
        if (u.originalUsername) deletedUsernames.add(u.originalUsername.toLowerCase());
        if (u.email) deletedEmails.add(u.email.toLowerCase());
        if (u.originalEmail) deletedEmails.add(u.originalEmail.toLowerCase());
      } else {
        if (u.username) activeUsernames.add(u.username.toLowerCase());
        if (u.email) activeEmails.add(u.email.toLowerCase());
        if (u.role === PREK_ROLES.AOM && u.isActive && Array.isArray(u.centres)) {
          u.centres.forEach((c) => {
            const clean = String(c || "").trim();
            if (clean) activeAomCentres.set(clean.toLowerCase(), u.username);
          });
        }
      }
    }

    const created = [];
    const failed = [];

    for (let i = 0; i < rawRows.length; i++) {
      const rowNum = isFile ? i + 2 : i + 1;
      const norm = normalizeRowKeys(rawRows[i]);

      const rawZone = pickRowField(norm, ["zone", "zone name", "zonename"]);
      const rawCluster = pickRowField(norm, ["cluster", "cluster name", "clustername"]);
      const rawCentres = pickRowField(norm, [
        "centres",
        "centers",
        "centre",
        "center",
        "centre name",
        "center name",
        "centres / schools",
        "schools",
      ]);
      const rawName = pickRowField(norm, [
        "area operations manager (aom)",
        "area operations manager",
        "aom name",
        "aom",
        "name",
      ]);
      const rawEmail = pickRowField(norm, ["email", "email id", "email address"]);
      const rawUsername = pickRowField(norm, ["username", "user name"]);
      const rawPassword = pickRowField(norm, ["password", "pass"]);
      const rawMobile = pickRowField(norm, [
        "mobile no",
        "mobile no.",
        "mobile",
        "phone",
        "mobileno",
        "mobile_no",
        "contact no",
      ]);

      const cleanZone = rawZone !== undefined ? String(rawZone).trim() : "";
      const cleanCluster = rawCluster !== undefined ? String(rawCluster).trim() : "";
      const parsedCentres = parseDelimitedList(rawCentres);
      const cleanName = rawName !== undefined ? String(rawName).trim() : "";
      const cleanEmail = rawEmail !== undefined ? String(rawEmail).trim().toLowerCase() : "";
      const cleanUsername = rawUsername !== undefined ? String(rawUsername).trim().toLowerCase() : "";
      const cleanPassword = rawPassword !== undefined ? String(rawPassword).trim() : "";
      const cleanMobile = rawMobile !== undefined ? String(rawMobile).trim() : "";

      const missingFields = [];
      if (!cleanZone) missingFields.push("Zone");
      if (parsedCentres.length === 0) missingFields.push("Centres");
      if (!cleanName) missingFields.push("Area Operations Manager (AOM)");
      if (!cleanEmail) missingFields.push("Email");
      if (!cleanUsername) missingFields.push("Username");
      if (!cleanPassword) missingFields.push("Password");
      if (!cleanMobile) missingFields.push("Mobile No");

      if (missingFields.length > 0) {
        failed.push({
          row: rowNum,
          username: cleanUsername || "",
          email: cleanEmail || "",
          centres: parsedCentres.join(", "),
          reason: `Missing required field(s): ${missingFields.join(", ")}.`,
        });
        continue;
      }

      const conflictingCentres = parsedCentres.filter((c) =>
        activeAomCentres.has(c.toLowerCase())
      );
      if (conflictingCentres.length > 0) {
        const conflictDetails = conflictingCentres.map(
          (c) => `'${c}' (managed by @${activeAomCentres.get(c.toLowerCase())})`
        );
        failed.push({
          row: rowNum,
          username: cleanUsername,
          email: cleanEmail,
          centres: parsedCentres.join(", "),
          reason: `Centre allocation conflict: A single centre cannot have multiple AOMs. Conflicting: ${conflictDetails.join(", ")}.`,
        });
        continue;
      }

      if (activeUsernames.has(cleanUsername)) {
        failed.push({
          row: rowNum,
          username: cleanUsername,
          email: cleanEmail,
          centres: parsedCentres.join(", "),
          reason: `Username '@${cleanUsername}' is already taken.`,
        });
        continue;
      }

      if (activeEmails.has(cleanEmail)) {
        failed.push({
          row: rowNum,
          username: cleanUsername,
          email: cleanEmail,
          centres: parsedCentres.join(", "),
          reason: `Email '${cleanEmail}' is already registered.`,
        });
        continue;
      }

      if (deletedUsernames.has(cleanUsername) || deletedEmails.has(cleanEmail)) {
        failed.push({
          row: rowNum,
          username: cleanUsername,
          email: cleanEmail,
          centres: parsedCentres.join(", "),
          reason: "Username or email belongs to a soft-deleted account (restore it instead).",
        });
        continue;
      }

      try {
        const newUser = new User({
          name: cleanName,
          username: cleanUsername,
          email: cleanEmail,
          phone: cleanMobile,
          password: encrypt(cleanPassword),
          role: PREK_ROLES.AOM,
          zone: cleanZone,
          zones: [cleanZone],
          cluster: cleanCluster,
          clusters: cleanCluster ? [cleanCluster] : [],
          centres: parsedCentres,
          isActive: true,
        });

        await newUser.save();

        activeUsernames.add(cleanUsername);
        activeEmails.add(cleanEmail);
        parsedCentres.forEach((c) => activeAomCentres.set(c.toLowerCase(), cleanUsername));

        created.push({
          row: rowNum,
          id: newUser._id,
          name: newUser.name,
          username: newUser.username,
          email: newUser.email,
          phone: newUser.phone,
          role: newUser.role,
          zone: newUser.zone,
          zones: newUser.zones,
          cluster: newUser.cluster,
          clusters: newUser.clusters,
          centres: newUser.centres,
          isActive: newUser.isActive,
        });
      } catch (rowErr) {
        failed.push({
          row: rowNum,
          username: cleanUsername,
          email: cleanEmail,
          centres: parsedCentres.join(", "),
          reason: rowErr.message || "Failed to create AOM.",
        });
      }
    }

    await recordAuditLog({
      req,
      action: "USER_BULK_IMPORT_AOM",
      entityType: "User",
      details: {
        totalRows: rawRows.length,
        createdCount: created.length,
        failedCount: failed.length,
      },
    });

    const statusCode = created.length === 0 && failed.length > 0 ? 400 : 201;
    return res.status(statusCode).json({
      success: created.length > 0,
      message: `Bulk AOM import completed: ${created.length} created, ${failed.length} failed.`,
      summary: {
        totalRows: rawRows.length,
        createdCount: created.length,
        failedCount: failed.length,
      },
      created,
      failed,
    });
  } catch (err) {
    console.error("BULK IMPORT AOM ERROR:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * Bulk Import Feedback Team members (Central Admin, or users granted 'users.bulk_import')
 * Accepts either:
 * - Multipart Excel/CSV file (`file` field: .xlsx, .xls, .csv)
 * - JSON body (`rows`, `feedbackTeamList`, `data`, or raw array)
 *
 * Expected fields / columns:
 * - Zone (required)
 * - Centres (required; comma-separated. Any number of Feedback Team members per centre)
 * - Cluster (optional)
 * - Name / Feedback Team Member (required)
 * - Email (required)
 * - Username (required)
 * - Password (required)
 * - Mobile No (required)
 * - Permissions (optional; comma-separated keys, applied only when the importer is Central)
 */
export const bulkImportFeedbackTeam = async (req, res) => {
  try {
    if (!canPerform(req.user, PERMISSIONS.USERS_BULK_IMPORT)) {
      return res.status(403).json({
        success: false,
        message: "Only Central (All-Activity Admin) can bulk import Feedback Team accounts (or users granted 'users.bulk_import').",
      });
    }

    const { rows: rawRows, isFile, error: extractError } = extractBulkRows(req, [
      "rows",
      "feedbackTeamList",
      "data",
    ]);
    if (extractError) {
      return res.status(400).json({ success: false, message: extractError });
    }
    if (!Array.isArray(rawRows) || rawRows.length === 0) {
      return res.status(400).json({
        success: false,
        message: "No Feedback Team rows found to import.",
      });
    }

    const requesterIsCentral = isCentralUser(req.user);

    const existingUsers = await User.find({})
      .select("username email originalUsername originalEmail isDeleted")
      .lean();

    const activeUsernames = new Set();
    const activeEmails = new Set();
    const deletedUsernames = new Set();
    const deletedEmails = new Set();

    for (const u of existingUsers) {
      if (u.isDeleted) {
        if (u.username) deletedUsernames.add(u.username.toLowerCase());
        if (u.originalUsername) deletedUsernames.add(u.originalUsername.toLowerCase());
        if (u.email) deletedEmails.add(u.email.toLowerCase());
        if (u.originalEmail) deletedEmails.add(u.originalEmail.toLowerCase());
      } else {
        if (u.username) activeUsernames.add(u.username.toLowerCase());
        if (u.email) activeEmails.add(u.email.toLowerCase());
      }
    }

    const created = [];
    const failed = [];

    for (let i = 0; i < rawRows.length; i++) {
      const rowNum = isFile ? i + 2 : i + 1;
      const norm = normalizeRowKeys(rawRows[i]);

      const rawZone = pickRowField(norm, ["zone", "zone name", "zonename"]);
      const rawCentres = pickRowField(norm, [
        "centres",
        "centre",
        "centers",
        "center",
        "centre name",
        "centre names",
        "school",
        "schools",
      ]);
      const rawCluster = pickRowField(norm, ["cluster", "cluster name", "clustername"]);
      const rawName = pickRowField(norm, [
        "feedback team member",
        "feedback team",
        "feedback member",
        "member name",
        "name",
      ]);
      const rawEmail = pickRowField(norm, ["email", "email id", "email address"]);
      const rawUsername = pickRowField(norm, ["username", "user name"]);
      const rawPassword = pickRowField(norm, ["password", "pass"]);
      const rawMobile = pickRowField(norm, [
        "mobile no",
        "mobile no.",
        "mobile",
        "phone",
        "mobileno",
        "mobile_no",
        "contact no",
      ]);
      const rawPermissions = pickRowField(norm, ["permissions", "permission"]);

      const cleanZone = rawZone !== undefined ? String(rawZone).trim() : "";
      const parsedCentres = parseDelimitedList(rawCentres);
      const cleanCluster = rawCluster !== undefined ? String(rawCluster).trim() : "";
      const cleanName = rawName !== undefined ? String(rawName).trim() : "";
      const cleanEmail = rawEmail !== undefined ? String(rawEmail).trim().toLowerCase() : "";
      const cleanUsername = rawUsername !== undefined ? String(rawUsername).trim().toLowerCase() : "";
      const cleanPassword = rawPassword !== undefined ? String(rawPassword).trim() : "";
      const cleanMobile = rawMobile !== undefined ? String(rawMobile).trim() : "";

      const rowInfo = {
        row: rowNum,
        username: cleanUsername || "",
        email: cleanEmail || "",
        centres: parsedCentres.join(", "),
      };

      const missingFields = [];
      if (!cleanZone) missingFields.push("Zone");
      if (parsedCentres.length === 0) missingFields.push("Centres");
      if (!cleanName) missingFields.push("Name");
      if (!cleanEmail) missingFields.push("Email");
      if (!cleanUsername) missingFields.push("Username");
      if (!cleanPassword) missingFields.push("Password");
      if (!cleanMobile) missingFields.push("Mobile No");

      if (missingFields.length > 0) {
        failed.push({ ...rowInfo, reason: `Missing required field(s): ${missingFields.join(", ")}.` });
        continue;
      }

      // Optional permissions column: only Central may grant permissions
      let rowPermissions = [];
      if (rawPermissions !== undefined) {
        if (!requesterIsCentral) {
          failed.push({ ...rowInfo, reason: "Only Central administrators can grant permissions (remove the Permissions column)." });
          continue;
        }
        const sanitized = sanitizePermissions(rawPermissions);
        if (sanitized.error) {
          failed.push({ ...rowInfo, reason: sanitized.error });
          continue;
        }
        rowPermissions = sanitized.permissions;
      }

      if (activeUsernames.has(cleanUsername)) {
        failed.push({ ...rowInfo, reason: `Username '@${cleanUsername}' is already taken.` });
        continue;
      }

      if (activeEmails.has(cleanEmail)) {
        failed.push({ ...rowInfo, reason: `Email '${cleanEmail}' is already registered.` });
        continue;
      }

      if (deletedUsernames.has(cleanUsername) || deletedEmails.has(cleanEmail)) {
        failed.push({
          ...rowInfo,
          reason: "Username or email belongs to a soft-deleted account (restore it instead).",
        });
        continue;
      }

      try {
        const newUser = new User({
          name: cleanName,
          username: cleanUsername,
          email: cleanEmail,
          phone: cleanMobile,
          password: encrypt(cleanPassword),
          role: PREK_ROLES.FEEDBACK_TEAM,
          zone: cleanZone,
          zones: [cleanZone],
          cluster: cleanCluster || undefined,
          clusters: cleanCluster ? [cleanCluster] : [],
          centres: parsedCentres,
          permissions: rowPermissions,
          permissionsUpdatedAt: rowPermissions.length > 0 ? new Date() : null,
          permissionsUpdatedBy: rowPermissions.length > 0 ? req.user?.id || null : null,
          isActive: true,
        });

        await newUser.save();

        activeUsernames.add(cleanUsername);
        activeEmails.add(cleanEmail);

        created.push({
          row: rowNum,
          id: newUser._id,
          name: newUser.name,
          username: newUser.username,
          email: newUser.email,
          phone: newUser.phone,
          role: newUser.role,
          zone: newUser.zone,
          zones: newUser.zones,
          cluster: newUser.cluster || "",
          clusters: newUser.clusters,
          centres: newUser.centres,
          permissions: newUser.permissions || [],
          isActive: newUser.isActive,
        });
      } catch (rowErr) {
        failed.push({ ...rowInfo, reason: rowErr.message || "Failed to create Feedback Team member." });
      }
    }

    await recordAuditLog({
      req,
      action: "USER_BULK_IMPORT_FEEDBACK_TEAM",
      entityType: "User",
      details: {
        totalRows: rawRows.length,
        createdCount: created.length,
        failedCount: failed.length,
      },
    });

    const statusCode = created.length === 0 && failed.length > 0 ? 400 : 201;
    return res.status(statusCode).json({
      success: created.length > 0,
      message: `Bulk Feedback Team import completed: ${created.length} created, ${failed.length} failed.`,
      summary: {
        totalRows: rawRows.length,
        createdCount: created.length,
        failedCount: failed.length,
      },
      created,
      failed,
    });
  } catch (err) {
    console.error("BULK IMPORT FEEDBACK TEAM ERROR:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * FR-1.4: List Provisioned Users
 * - Central & National Head: All users across all zones (with decrypted passwords)
 * - RSO: Staff strictly within their own assigned zone (co-RSOs in the same zone, BMs, AOMs; NEVER other zones)
 * - BM: AOMs strictly within their assigned cluster & zone
 */
export const getUsers = async (req, res) => {
  try {
    const requesterRole = normalizePrekRole(req.user?.role);
    const isCentral =
      requesterRole === PREK_ROLES.CENTRAL || req.user?.role === "superAdmin";
    const isNationalHead = requesterRole === PREK_ROLES.NATIONAL_HEAD;
    const isCentralOrNational = isCentral || isNationalHead;
    // users.view grant: list all users like Central (passwords stay hidden for non Central/National)
    const hasUsersViewGrant = !isCentral && hasGrantedPermission(req.user, PERMISSIONS.USERS_VIEW);
    const isRSO = requesterRole === PREK_ROLES.RSO && !hasUsersViewGrant;
    const isBM = requesterRole === PREK_ROLES.BM && !hasUsersViewGrant;

    if (!isCentralOrNational && !isRSO && !isBM && !hasUsersViewGrant) {
      return res.status(403).json({
        success: false,
        message: "Access denied. Only Central, National Head, RSO, Business Managers, or users granted 'users.view' can list staff.",
      });
    }

    const {
      role,
      zone,
      cluster: queryCluster,
      search,
      includeDeleted,
      nationalHead,
      nationalHeadId,
      status,
      isActive,
    } = req.query;
    const allowDeleted = (isCentralOrNational || hasUsersViewGrant) && (includeDeleted === "true" || includeDeleted === true);
    const andConditions = allowDeleted ? [] : [{ isDeleted: { $ne: true } }];

    const reqZones = normalizeZonesList(req.user?.zone, req.user?.zones);
    const reqZone = req.user?.zone ? String(req.user.zone).trim() : (reqZones[0] || "");
    const reqClusters = normalizeClustersList(req.user?.cluster, req.user?.clusters);
    const reqCluster = req.user?.cluster ? String(req.user.cluster).trim() : (reqClusters[0] || "");

    if (isRSO) {
      if (reqZones.length === 0) {
        return res.status(200).json({ success: true, total: 0, data: [] });
      }
      // Strictly lock RSO to their own assigned zone(s) (peer RSOs + BMs + AOMs in those zones)
      const zoneRegexes = buildZoneRegexList(reqZones);
      andConditions.push({ $or: [{ zone: { $in: zoneRegexes } }, { zones: { $in: zoneRegexes } }] });
      andConditions.push({
        role: { $in: [PREK_ROLES.RSO, PREK_ROLES.BM, PREK_ROLES.AOM, PREK_ROLES.FEEDBACK_TEAM] },
      });

      if (role) {
        const requestedRole = normalizePrekRole(role) || role;
        andConditions.push({ role: requestedRole });
      }
      if (queryCluster) {
        const cRegex = new RegExp(`^${escapeRegex(String(queryCluster).trim())}$`, "i");
        andConditions.push({ $or: [{ cluster: cRegex }, { clusters: cRegex }] });
      }
      // If RSO tries to query a different zone, intersect so it returns 0 records (never leaks another zone)
      if (zone && String(zone).trim().toLowerCase() !== "all") {
        const zRegex = new RegExp(`^${escapeRegex(String(zone).trim())}$`, "i");
        andConditions.push({ $or: [{ zone: zRegex }, { zones: zRegex }] });
      }
    } else if (isBM) {
      // Business Manager is strictly scoped to view AOMs & Feedback Team under their assigned cluster(s) (never peer clusters)
      andConditions.push({ role: { $in: [PREK_ROLES.AOM, PREK_ROLES.FEEDBACK_TEAM] } });
      if (reqClusters.length === 0) {
        return res.status(200).json({ success: true, total: 0, data: [] });
      }

      const clusterRegexes = buildZoneRegexList(reqClusters);
      const clusterCentres = await Centre.find({
        cluster: { $in: clusterRegexes },
        isDeleted: false,
      })
        .select("name")
        .lean();
      const clusterCentreNames = clusterCentres.map((c) => c.name);

      const bmMatchConditions = [
        { cluster: { $in: clusterRegexes } },
        { clusters: { $in: clusterRegexes } },
      ];
      if (clusterCentreNames.length > 0) {
        bmMatchConditions.push({ centres: { $in: clusterCentreNames } });
      }
      andConditions.push({ $or: bmMatchConditions });

      if (reqZone) {
        andConditions.push({ zone: { $regex: `^${escapeRegex(reqZone)}$`, $options: "i" } });
      }
      if (zone && String(zone).trim().toLowerCase() !== "all") {
        const zRegex = new RegExp(`^${escapeRegex(String(zone).trim())}$`, "i");
        andConditions.push({ $or: [{ zone: zRegex }, { zones: zRegex }] });
      }
    } else if (isNationalHead && !hasUsersViewGrant) {
      const isScopedNH =
        Boolean(req.user?.scopedToNationalHead) || Array.isArray(req.user?.zones);
      if (isScopedNH) {
        if (reqZones.length === 0) {
          return res.status(200).json({ success: true, total: 0, data: [] });
        }
        andConditions.push(
          await buildNationalHeadHierarchyCondition(req.user?.id, reqZones)
        );
      }
      if (role) andConditions.push({ role: normalizePrekRole(role) || role });
      if (queryCluster) {
        const cRegex = new RegExp(`^${escapeRegex(String(queryCluster).trim())}$`, "i");
        andConditions.push({ $or: [{ cluster: cRegex }, { clusters: cRegex }] });
      }
      if (zone && String(zone).trim().toLowerCase() !== "all") {
        const zRegex = new RegExp(`^${escapeRegex(String(zone).trim())}$`, "i");
        andConditions.push({ $or: [{ zone: zRegex }, { zones: zRegex }] });
      }
    } else {
      // Central Admin (or any user granted users.view)
      if (role) andConditions.push({ role: normalizePrekRole(role) || role });
      if (queryCluster) {
        const cRegex = new RegExp(`^${escapeRegex(String(queryCluster).trim())}$`, "i");
        andConditions.push({ $or: [{ cluster: cRegex }, { clusters: cRegex }] });
      }
      if (zone && String(zone).trim().toLowerCase() !== "all") {
        const zRegex = new RegExp(`^${escapeRegex(String(zone).trim())}$`, "i");
        andConditions.push({ $or: [{ zone: zRegex }, { zones: zRegex }] });
      }
    }

    const filterNationalHead = nationalHead !== undefined ? nationalHead : nationalHeadId;
    if (
      filterNationalHead !== undefined &&
      String(filterNationalHead).trim() !== "" &&
      String(filterNationalHead).trim().toLowerCase() !== "all"
    ) {
      const cleanNh = String(filterNationalHead).trim();
      if (["unassigned", "null", "none"].includes(cleanNh.toLowerCase())) {
        andConditions.push({ nationalHead: null });
      } else if (!mongoose.Types.ObjectId.isValid(cleanNh)) {
        return res.status(400).json({
          success: false,
          message: `Invalid nationalHead filter ID: '${cleanNh}'.`,
        });
      } else {
        const targetNhZones = await resolveNationalHeadZones(cleanNh);
        andConditions.push(
          await buildNationalHeadHierarchyCondition(cleanNh, targetNhZones)
        );
      }
    }

    if (isActive !== undefined && String(isActive).trim() !== "" && String(isActive).trim().toLowerCase() !== "all") {
      andConditions.push({ isActive: isActive === "true" || isActive === true });
    } else if (status !== undefined && String(status).trim() !== "") {
      const cleanStatus = String(status).trim().toLowerCase();
      if (cleanStatus === "active" || cleanStatus === "true") {
        andConditions.push({ isActive: true, isLocked: { $ne: true } });
      } else if (cleanStatus === "inactive" || cleanStatus === "false") {
        andConditions.push({ isActive: false });
      } else if (cleanStatus === "locked") {
        andConditions.push({ isLocked: true });
      }
    }

    if (search && String(search).trim()) {
      const s = escapeRegex(String(search).trim());
      andConditions.push({
        $or: [
          { name: { $regex: s, $options: "i" } },
          { username: { $regex: s, $options: "i" } },
          { email: { $regex: s, $options: "i" } },
          { cluster: { $regex: s, $options: "i" } },
        ],
      });
    }

    const filter =
      andConditions.length === 0
        ? {}
        : andConditions.length === 1
        ? andConditions[0]
        : { $and: andConditions };

    const users = await User.find(filter)
      .populate("nationalHead", "name username email")
      .sort({ createdAt: -1 })
      .lean();

    // Include plain-text decrypted password for administrative user review (Central/National only)
    const usersFormatted = users.map((u) => {
      const copy = { ...u };
      copy.zones = normalizeZonesList(u.zone, u.zones);
      copy.clusters = normalizeClustersList(u.cluster, u.clusters);
      if (isCentralOrNational) {
        copy.password = u.password ? decrypt(u.password) : "";
      } else {
        delete copy.password;
      }
      return copy;
    });

    return res.status(200).json({
      success: true,
      total: usersFormatted.length,
      data: usersFormatted,
    });
  } catch (err) {
    if (err.code === 11000) {
      const dupField = Object.keys(err.keyPattern || {})[0] || "field";
      return res.status(400).json({
        success: false,
        message: `Duplicate ${dupField}: this ${dupField} already exists in the database.`,
      });
    }
    return res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * FR-1.4: Update User Details & Assignment (Name, Username, Email, Phone, Password, Role, Zone, Cluster, Centres, Status)
 */
export const updateUser = async (req, res) => {
  try {
    const requesterRole = normalizePrekRole(req.user?.role);
    if (!canPerform(req.user, PERMISSIONS.USERS_UPDATE)) {
      return res.status(403).json({
        success: false,
        message: "Only Central (All-Activity Admin) can update user assignments (or users granted 'users.update') (FR-1.4).",
      });
    }

    const { id } = req.params;
    const {
      name,
      username,
      email,
      phone,
      mobileNo,
      password,
      newPassword,
      role,
      zone,
      zones,
      nationalHead,
      nationalHeadId,
      cluster,
      clusters,
      centres,
      isActive,
      isLocked,
    } = req.body;

    const user = await User.findById(id);
    if (!user) {
      return res.status(404).json({ success: false, message: "User not found." });
    }

    const centralBlock = getCentralTargetBlock(req.user, user);
    if (centralBlock) {
      return res.status(403).json({ success: false, message: centralBlock });
    }

    const targetRole = role ? normalizePrekRole(role) : user.role;
    if (role && !targetRole) {
      return res.status(400).json({
        success: false,
        message: `Invalid role: '${role}'. Allowed Pre-K roles are: AOM, BM, RSO, National Head, Central, Feedback Team.`,
      });
    }

    // Delegated editors can never promote anyone to Central
    if (targetRole === PREK_ROLES.CENTRAL && !isCentralUser(req.user)) {
      return res.status(403).json({
        success: false,
        message: "Access denied: Only Central administrators can assign the Central role.",
      });
    }

    // Optional permission replacement (Central only)
    let updatedPermissions;
    if (req.body.permissions !== undefined) {
      if (!isCentralUser(req.user)) {
        return res.status(403).json({
          success: false,
          message: "Only Central administrators can grant permissions.",
        });
      }
      const sanitized = sanitizePermissions(req.body.permissions);
      if (sanitized.error) {
        return res.status(400).json({ success: false, message: sanitized.error, invalid: sanitized.invalid });
      }
      updatedPermissions = sanitized.permissions;
    }

    const targetCentres = centres !== undefined
      ? (Array.isArray(centres) ? centres.map((c) => String(c).trim()).filter(Boolean) : [String(centres).trim()])
      : user.centres;

    // BRD Section 5 & FR-1.3: 1-AOM-per-centre allocation rule
    // Prevent assigning the same centre to multiple AOMs to guarantee strict peer isolation
    if (targetRole === PREK_ROLES.AOM && Array.isArray(targetCentres) && targetCentres.length > 0) {
      const conflictingUsers = await User.find({
        role: PREK_ROLES.AOM,
        _id: { $ne: user._id },
        isActive: true,
        isDeleted: { $ne: true },
        centres: { $in: targetCentres },
      }).select("name username centres");

      if (conflictingUsers.length > 0) {
        const conflicts = [];
        conflictingUsers.forEach((u) => {
          const overlap = u.centres.filter((c) => targetCentres.includes(c));
          conflicts.push(`${u.name} (@${u.username}) already manages: ${overlap.join(", ")}`);
        });
        return res.status(400).json({
          success: false,
          message: `Centre allocation conflict: A single centre cannot have multiple AOMs. Conflicting assignments: ${conflicts.join("; ")}`,
          conflicts,
        });
      }
    }

    // Check if another active BM already manages any of these clusters; require explicit confirmation to proceed
    const hasClusterUpdate = cluster !== undefined || clusters !== undefined;
    const updatedClusters = hasClusterUpdate
      ? normalizeClustersList(cluster, clusters)
      : normalizeClustersList(user.cluster, user.clusters);
    if (targetRole === PREK_ROLES.BM && updatedClusters.length > 0 && !isClusterOverlapConfirmed(req.body)) {
      const conflict = await findBmClusterConflicts(updatedClusters, user._id);
      if (conflict) {
        return res.status(409).json({
          success: false,
          requiresConfirmation: true,
          conflictType: "CLUSTER_HAS_EXISTING_BM",
          message: conflict.message,
          overlappingClusters: conflict.overlappingClusters,
          conflictingBM: conflict.conflictingBM,
          conflictingBMs: conflict.conflictingBMs,
        });
      }
    }

    if (name && typeof name === "string" && name.trim()) {
      user.name = name.trim();
    }

    // Username update handling: allow keeping own username, block duplicates belonging to other users in DB
    if (username && typeof username === "string" && username.trim()) {
      const usernameLower = username.toLowerCase().trim();
      if (usernameLower !== (user.username || "").toLowerCase()) {
        const existingActiveUsername = await User.findOne({
          username: usernameLower,
          _id: { $ne: user._id },
          isDeleted: { $ne: true },
        });
        if (existingActiveUsername) {
          return res.status(400).json({
            success: false,
            message: `Duplicate username: '@${usernameLower}' already exists for another user.`,
          });
        }

        const existingDeletedUsername = await User.findOne({
          $or: [{ username: usernameLower }, { originalUsername: usernameLower }],
          _id: { $ne: user._id },
          isDeleted: true,
        });
        if (existingDeletedUsername) {
          return res.status(409).json({
            success: false,
            canRestore: true,
            conflictType: "ALREADY_EXISTS_DELETED",
            message: `Duplicate username: '@${usernameLower}' already exists in a soft-deleted account. Please choose a different username or restore that account.`,
            existingId: existingDeletedUsername._id,
          });
        }

        user.username = usernameLower;
      }
    }

    // Email update handling: allow keeping own email, block duplicates belonging to other users in DB
    if (email && typeof email === "string" && email.trim()) {
      const emailLower = email.toLowerCase().trim();
      if (emailLower !== (user.email || "").toLowerCase()) {
        const existingActiveEmail = await User.findOne({
          email: emailLower,
          _id: { $ne: user._id },
          isDeleted: { $ne: true },
        });
        if (existingActiveEmail) {
          return res.status(400).json({
            success: false,
            message: `Duplicate email: '${emailLower}' is already registered by another user.`,
          });
        }

        const existingDeletedEmail = await User.findOne({
          $or: [{ email: emailLower }, { originalEmail: emailLower }],
          _id: { $ne: user._id },
          isDeleted: true,
        });
        if (existingDeletedEmail) {
          return res.status(409).json({
            success: false,
            canRestore: true,
            conflictType: "ALREADY_EXISTS_DELETED",
            message: `Duplicate email: '${emailLower}' already exists in a soft-deleted account. Please use a different email or restore that account.`,
            existingId: existingDeletedEmail._id,
          });
        }

        user.email = emailLower;
      }
    }

    const previousNationalHeadId = user.nationalHead;
    if (role) user.role = targetRole;
    if (zone !== undefined || zones !== undefined) {
      const updatedZones = normalizeZonesList(zone, zones);
      if (targetRole === PREK_ROLES.RSO && updatedZones.length === 0) {
        return res.status(400).json({
          success: false,
          message: "At least one zone is required for RSO role (e.g. West, North, South, East, Central).",
        });
      }
      user.zone = updatedZones[0] || "";
      user.zones =
        targetRole === PREK_ROLES.RSO
          ? updatedZones
          : user.zone
          ? [user.zone]
          : [];
    } else if (role) {
      user.zones = normalizeZonesList(user.zone, user.zones);
    }
    if (targetRole !== PREK_ROLES.RSO) {
      user.nationalHead = null;
    } else if (nationalHead !== undefined || nationalHeadId !== undefined) {
      const nhInput = nationalHead !== undefined ? nationalHead : nationalHeadId;
      if (nhInput === null || String(nhInput).trim() === "") {
        return res.status(400).json({
          success: false,
          message: "National Head is required for RSO role.",
        });
      }
      const resolved = await resolveNationalHeadRef(nhInput);
      if (resolved.error) {
        return res.status(400).json({ success: false, message: resolved.error });
      }
      user.nationalHead = resolved.nationalHeadId;
    } else if (!user.nationalHead) {
      return res.status(400).json({
        success: false,
        message: "National Head is required for RSO role.",
      });
    }
    if (hasClusterUpdate) {
      user.cluster = updatedClusters[0] || "";
      user.clusters =
        targetRole === PREK_ROLES.BM
          ? updatedClusters
          : user.cluster
          ? [user.cluster]
          : [];
    } else if (role) {
      user.clusters = normalizeClustersList(user.cluster, user.clusters);
    }
    if (centres !== undefined) user.centres = targetCentres;
    const contactNumber = phone !== undefined && phone !== null ? phone : mobileNo;
    if (contactNumber !== undefined && contactNumber !== null) {
      user.phone = String(contactNumber).trim();
    }
    if (typeof isActive === "boolean") user.isActive = isActive;
    if (typeof isLocked === "boolean") {
      user.isLocked = isLocked;
      if (!isLocked) {
        user.failedLoginAttempts = 0;
        user.lockUntil = null;
      }
    }

    if (updatedPermissions !== undefined) {
      user.permissions = targetRole === PREK_ROLES.CENTRAL ? [] : updatedPermissions;
      user.permissionsUpdatedAt = new Date();
      user.permissionsUpdatedBy = req.user?.id || null;
    } else if (targetRole === PREK_ROLES.CENTRAL && user.permissions?.length) {
      // Central holds every permission by role; explicit grants are redundant
      user.permissions = [];
    }

    // Password update handling (accepts password or newPassword)
    const updatedPassword = password || newPassword;
    let passwordUpdated = false;
    if (updatedPassword && typeof updatedPassword === "string" && updatedPassword.trim()) {
      user.password = encrypt(updatedPassword.trim());
      user.isLocked = false;
      user.failedLoginAttempts = 0;
      user.lockUntil = null;
      passwordUpdated = true;
    }

    await user.save();
    await user.populate("nationalHead", "name username email");

    invalidateAuthCacheIds(user._id, previousNationalHeadId, user.nationalHead?._id || user.nationalHead);

    await recordAuditLog({
      req,
      action: "USER_UPDATED",
      entityType: "User",
      entityId: user._id,
      details: {
        updatedUsername: user.username,
        role: user.role,
        zone: user.zone,
        zones: normalizeZonesList(user.zone, user.zones),
        nationalHead: user.nationalHead?._id || user.nationalHead || null,
        isActive: user.isActive,
        passwordUpdated,
      },
    });

    return res.status(200).json({
      success: true,
      message: `User ${user.username} updated successfully.${passwordUpdated ? " Password updated." : ""}`,
      data: {
        id: user._id,
        name: user.name,
        username: user.username,
        email: user.email,
        phone: user.phone || "",
        role: user.role,
        zone: user.zone,
        zones: normalizeZonesList(user.zone, user.zones),
        nationalHead: user.nationalHead
          ? {
              id: user.nationalHead._id,
              name: user.nationalHead.name,
              username: user.nationalHead.username,
              email: user.nationalHead.email,
            }
          : null,
        cluster: user.cluster,
        clusters: normalizeClustersList(user.cluster, user.clusters),
        centres: user.centres,
        permissions: user.permissions || [],
        isActive: user.isActive,
        isLocked: user.isLocked,
        password: user.password ? decrypt(user.password) : "",
      },
    });
  } catch (err) {
    if (err.code === 11000) {
      const dupField = Object.keys(err.keyPattern || {})[0] || "field";
      return res.status(400).json({
        success: false,
        message: `Duplicate ${dupField}: this ${dupField} already exists in the database.`,
      });
    }
    return res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * FR-1.6: Administrator Unlock Account
 */
export const unlockUser = async (req, res) => {
  try {
    const requesterRole = normalizePrekRole(req.user?.role);
    if (!canPerform(req.user, PERMISSIONS.USERS_STATUS)) {
      return res.status(403).json({
        success: false,
        message: "Only Central administrators can unlock accounts (or users granted 'users.status').",
      });
    }

    const { id } = req.params;
    const user = await User.findById(id);
    if (!user) {
      return res.status(404).json({ success: false, message: "User not found." });
    }

    const centralBlock = getCentralTargetBlock(req.user, user);
    if (centralBlock) {
      return res.status(403).json({ success: false, message: centralBlock });
    }

    user.isLocked = false;
    user.failedLoginAttempts = 0;
    user.lockUntil = null;
    await user.save();

    await recordAuditLog({
      req,
      action: "ACCOUNT_UNLOCKED_BY_ADMIN",
      entityType: "User",
      entityId: user._id,
      details: { unlockedUsername: user.username },
    });

    return res.status(200).json({
      success: true,
      message: `Account for ${user.username} has been unlocked successfully.`,
    });
  } catch (err) {
    if (err.code === 11000) {
      const dupField = Object.keys(err.keyPattern || {})[0] || "field";
      return res.status(400).json({
        success: false,
        message: `Duplicate ${dupField}: this ${dupField} already exists in the database.`,
      });
    }
    return res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * FR-1.4: Password Reset by User ID (Self-Reset with old/new password OR Central Admin Override)
 * `username` is NOT required.
 * Accepts `oldPassword` (or `oldPass`) and `newPassword` (or `newPass`).
 */
export const adminResetPassword = async (req, res) => {
  try {
    const requesterRole = normalizePrekRole(req.user?.role);
    const { id } = req.params;
    const oldPassword = req.body.oldPassword || req.body.oldPass || req.body.currentPassword;
    const newPassword = req.body.newPassword || req.body.newPass || req.body.password;

    if (!newPassword) {
      return res.status(400).json({
        success: false,
        message: "newPassword (or newPass) is required.",
        missingFields: ["newPassword"],
      });
    }

    const user = await User.findById(id);
    if (!user) {
      return res.status(404).json({ success: false, message: "User not found." });
    }

    const isSelf = req.user?.id && req.user.id.toString() === user._id.toString();
    const isCentralAdmin = canPerform(req.user, PERMISSIONS.USERS_RESET_PASSWORD);

    if (!isSelf && !isCentralAdmin) {
      return res.status(403).json({
        success: false,
        message: "You can only reset your own password. Central administrator privileges (or the 'users.reset_password' permission) are required to reset other users' passwords.",
      });
    }

    if (!isSelf) {
      const centralBlock = getCentralTargetBlock(req.user, user);
      if (centralBlock) {
        return res.status(403).json({ success: false, message: centralBlock });
      }
    }

    // When resetting own password, oldPassword verification is mandatory
    if (isSelf || (!isCentralAdmin && oldPassword)) {
      if (!oldPassword) {
        return res.status(400).json({
          success: false,
          message: "oldPassword (or oldPass) is required.",
          missingFields: ["oldPassword"],
        });
      }

      const isMatch = comparePassword(String(oldPassword).trim(), user.password);
      if (!isMatch) {
        return res.status(400).json({
          success: false,
          message: "Incorrect old password. Please enter your valid current password.",
        });
      }

      if (String(oldPassword).trim() === String(newPassword).trim()) {
        return res.status(400).json({
          success: false,
          message: "New password cannot be the same as the old password.",
        });
      }
    }

    user.password = encrypt(String(newPassword).trim());
    user.isLocked = false;
    user.failedLoginAttempts = 0;
    user.lockUntil = null;
    await user.save();

    if (authCache && authCache.del) {
      authCache.del(user._id.toString());
    }

    await recordAuditLog({
      req,
      action: isCentralAdmin && !isSelf ? "PASSWORD_RESET_BY_ADMIN" : "PASSWORD_RESET",
      entityType: "User",
      entityId: user._id,
      details: { targetUsername: user.username, method: isSelf ? "self-reset" : "admin-reset" },
    });

    return res.status(200).json({
      success: true,
      message: `Password for ${user.username} has been reset successfully.`,
    });
  } catch (err) {
    if (err.code === 11000) {
      const dupField = Object.keys(err.keyPattern || {})[0] || "field";
      return res.status(400).json({
        success: false,
        message: `Duplicate ${dupField}: this ${dupField} already exists in the database.`,
      });
    }
    return res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * FR-1.4: Activate / Deactivate Account
 */
export const toggleUserActivation = async (req, res) => {
  try {
    const requesterRole = normalizePrekRole(req.user?.role);
    if (!canPerform(req.user, PERMISSIONS.USERS_STATUS)) {
      return res.status(403).json({
        success: false,
        message: "Only Central (All-Activity Admin) can activate or deactivate accounts (or users granted 'users.status').",
      });
    }

    const { id } = req.params;
    const { active } = req.body;

    if (typeof active !== "boolean") {
      return res.status(400).json({
        success: false,
        message: "active boolean (true/false) is required.",
      });
    }

    const user = await User.findById(id);
    if (!user) {
      return res.status(404).json({ success: false, message: "User not found." });
    }

    const centralBlock = getCentralTargetBlock(req.user, user);
    if (centralBlock) {
      return res.status(403).json({ success: false, message: centralBlock });
    }

    user.isActive = active;
    await user.save();
    invalidateAuthCacheIds(user._id, user.nationalHead);

    await recordAuditLog({
      req,
      action: active ? "USER_ACTIVATED" : "USER_DEACTIVATED",
      entityType: "User",
      entityId: user._id,
      details: { username: user.username, active },
    });

    return res.status(200).json({
      success: true,
      message: `Account for ${user.username} ${active ? "activated" : "deactivated"} successfully.`,
      data: user,
    });
  } catch (err) {
    if (err.code === 11000) {
      const dupField = Object.keys(err.keyPattern || {})[0] || "field";
      return res.status(400).json({
        success: false,
        message: `Duplicate ${dupField}: this ${dupField} already exists in the database.`,
      });
    }
    return res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * FR-1.4 / Lifecycle: Soft Delete User Account
 * - Releases assigned centres so new/replacement staff can take over.
 * - Suffixes credentials to allow clean recreation without unique index collisions.
 * - Stores previousCentres and original credentials for potential restoration.
 */
export const softDeleteUser = async (req, res) => {
  try {
    const requesterRole = normalizePrekRole(req.user?.role);
    if (!canPerform(req.user, PERMISSIONS.USERS_DELETE)) {
      return res.status(403).json({
        success: false,
        message: "Only Central (All-Activity Admin) can delete user accounts (or users granted 'users.delete').",
      });
    }

    const { id } = req.params;
    const user = await User.findOne({
      _id: id,
      isDeleted: { $ne: true },
    });

    if (!user) {
      return res.status(404).json({ success: false, message: "User not found or already deleted." });
    }

    const centralBlock = getCentralTargetBlock(req.user, user);
    if (centralBlock) {
      return res.status(403).json({ success: false, message: centralBlock });
    }

    // Security: Prevent self-deletion
    if (req.user?.id && String(user._id) === String(req.user.id)) {
      return res.status(400).json({
        success: false,
        message: "Security restriction: You cannot delete your own administrator account.",
      });
    }

    const originalUsername = user.username;
    const originalEmail = user.email;
    const previousCentres = [...(user.centres || [])];

    user.originalUsername = originalUsername;
    user.originalEmail = originalEmail;
    user.previousCentres = previousCentres;

    // Release centres immediately so another AOM can be assigned to these schools
    user.centres = [];
    user.isDeleted = true;
    user.isActive = false;
    user.deletedAt = new Date();
    user.deletedBy = req.user?.id || req.user?._id;

    // Prefix username and email with deleted timestamp so new staff can use original username
    user.username = `deleted_${Date.now()}_${originalUsername}`;
    user.email = `deleted_${Date.now()}_${originalEmail}`;

    await user.save();
    invalidateAuthCacheIds(user._id, user.nationalHead);

    await recordAuditLog({
      req,
      action: "USER_SOFT_DELETED",
      entityType: "User",
      entityId: user._id,
      details: {
        originalUsername,
        originalEmail,
        role: user.role,
        zone: user.zone,
        releasedCentres: previousCentres,
      },
    });

    return res.status(200).json({
      success: true,
      message: `User '${originalUsername}' has been soft deleted successfully. Assigned centres have been released and can now be reassigned.`,
      data: {
        id: user._id,
        username: originalUsername,
        email: originalEmail,
        role: user.role,
        deletedAt: user.deletedAt,
        previousCentres,
      },
    });
  } catch (err) {
    console.error("SOFT DELETE USER ERROR:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * FR-1.4 / Lifecycle: List Soft-Deleted / Trashed Users
 * Central & National Head can review deleted accounts and their released assignments.
 */
export const getDeletedUsers = async (req, res) => {
  try {
    const requesterRole = normalizePrekRole(req.user?.role);
    if (
      requesterRole !== PREK_ROLES.CENTRAL &&
      requesterRole !== PREK_ROLES.NATIONAL_HEAD &&
      req.user?.role !== "superAdmin" &&
      !canPerform(req.user, PERMISSIONS.USERS_DELETE)
    ) {
      return res.status(403).json({
        success: false,
        message: "Only Central and National Head administrators can view deleted user accounts.",
      });
    }

    const { role, zone, search } = req.query;
    const filter = { isDeleted: true };

    if (role) filter.role = normalizePrekRole(role) || role;
    if (zone) {
      const zRegex = new RegExp(`^${escapeRegex(String(zone).trim())}$`, "i");
      filter.$or = [{ zone: zRegex }, { zones: zRegex }];
    }

    const filterNationalHead = nationalHead !== undefined ? nationalHead : nationalHeadId;
    if (
      filterNationalHead !== undefined &&
      String(filterNationalHead).trim() !== "" &&
      String(filterNationalHead).trim().toLowerCase() !== "all"
    ) {
      const cleanNh = String(filterNationalHead).trim();
      if (["unassigned", "null", "none"].includes(cleanNh.toLowerCase())) {
        andConditions.push({ nationalHead: null });
      } else if (!mongoose.Types.ObjectId.isValid(cleanNh)) {
        return res.status(400).json({
          success: false,
          message: `Invalid nationalHead filter ID: '${cleanNh}'.`,
        });
      } else {
        const targetNhZones = await resolveNationalHeadZones(cleanNh);
        andConditions.push(
          await buildNationalHeadHierarchyCondition(cleanNh, targetNhZones)
        );
      }
    }

    if (isActive !== undefined && String(isActive).trim() !== "" && String(isActive).trim().toLowerCase() !== "all") {
      andConditions.push({ isActive: isActive === "true" || isActive === true });
    } else if (status !== undefined && String(status).trim() !== "") {
      const cleanStatus = String(status).trim().toLowerCase();
      if (cleanStatus === "active" || cleanStatus === "true") {
        andConditions.push({ isActive: true, isLocked: { $ne: true } });
      } else if (cleanStatus === "inactive" || cleanStatus === "false") {
        andConditions.push({ isActive: false });
      } else if (cleanStatus === "locked") {
        andConditions.push({ isLocked: true });
      }
    }

    if (search && String(search).trim()) {
      const s = String(search).trim();
      filter.$or = [
        { name: { $regex: s, $options: "i" } },
        { originalUsername: { $regex: s, $options: "i" } },
        { originalEmail: { $regex: s, $options: "i" } },
        { username: { $regex: s, $options: "i" } },
        { email: { $regex: s, $options: "i" } },
      ];
    }

    const deletedUsers = await User.find(filter)
      .populate("deletedBy", "name username email")
      .sort({ deletedAt: -1 })
      .lean();

    const formatted = deletedUsers.map((u) => ({
      id: u._id,
      name: u.name,
      username: u.originalUsername || u.username.replace(/^deleted_\d+_/, ""),
      email: u.originalEmail || u.email.replace(/^deleted_\d+_/, ""),
      phone: u.phone || "",
      role: u.role,
      zone: u.zone || "",
      zones: normalizeZonesList(u.zone, u.zones),
      cluster: u.cluster || "",
      clusters: normalizeClustersList(u.cluster, u.clusters),
      previousCentres: u.previousCentres || [],
      deletedAt: u.deletedAt,
      deletedBy: u.deletedBy || null,
      isDeleted: true,
    }));

    return res.status(200).json({
      success: true,
      total: formatted.length,
      data: formatted,
    });
  } catch (err) {
    console.error("GET DELETED USERS ERROR:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * FR-1.4 / Lifecycle: Restore Soft-Deleted User Account
 * Checks:
 * 1. Has an active user already been created with this username or email? If yes, returns clear conflict error.
 * 2. If user is AOM, are any of their previous centres currently assigned to another active AOM? If yes, warns with conflict details.
 */
export const restoreUser = async (req, res) => {
  try {
    const requesterRole = normalizePrekRole(req.user?.role);
    if (!canPerform(req.user, PERMISSIONS.USERS_DELETE)) {
      return res.status(403).json({
        success: false,
        message: "Only Central (All-Activity Admin) can restore deleted user accounts (or users granted 'users.delete').",
      });
    }

    const { id } = req.params;
    const user = await User.findOne({ _id: id, isDeleted: true });
    if (!user) {
      return res.status(404).json({
        success: false,
        message: "Deleted user not found with ID: " + id,
      });
    }

    const centralBlock = getCentralTargetBlock(req.user, user);
    if (centralBlock) {
      return res.status(403).json({ success: false, message: centralBlock });
    }

    const targetUsername = (user.originalUsername || user.username.replace(/^deleted_\d+_/, "")).toLowerCase().trim();
    const targetEmail = (user.originalEmail || user.email.replace(/^deleted_\d+_/, "")).toLowerCase().trim();

    // 1. Conflict Check: Check if an active user was created with this username or email while this user was deleted
    const activeUsernameConflict = await User.findOne({
      username: targetUsername,
      isDeleted: { $ne: true },
    }).select("name username email role");

    if (activeUsernameConflict) {
      return res.status(409).json({
        success: false,
        message: `Cannot restore: An active user with username '@${targetUsername}' already exists (${activeUsernameConflict.name}, role: ${activeUsernameConflict.role}). To restore this user, either rename or delete the existing active user first.`,
        conflictType: "USERNAME_EXISTS",
        conflictingUser: {
          id: activeUsernameConflict._id,
          name: activeUsernameConflict.name,
          username: activeUsernameConflict.username,
          role: activeUsernameConflict.role,
        },
      });
    }

    const activeEmailConflict = await User.findOne({
      email: targetEmail,
      isDeleted: { $ne: true },
    }).select("name username email role");

    if (activeEmailConflict) {
      return res.status(409).json({
        success: false,
        message: `Cannot restore: An active user with email '${targetEmail}' already exists (${activeEmailConflict.name}, role: ${activeEmailConflict.role}). To restore this user, please update or remove the active user first.`,
        conflictType: "EMAIL_EXISTS",
        conflictingUser: {
          id: activeEmailConflict._id,
          name: activeEmailConflict.name,
          email: activeEmailConflict.email,
          role: activeEmailConflict.role,
        },
      });
    }

    // 2. Conflict Check: If AOM, check centre exclusivity against other active AOMs
    const targetCentres = req.body.centres !== undefined
      ? (Array.isArray(req.body.centres) ? req.body.centres.map((c) => String(c).trim()).filter(Boolean) : [String(req.body.centres).trim()])
      : (user.previousCentres || []);

    if (user.role === PREK_ROLES.AOM && targetCentres.length > 0) {
      const conflictingAOMs = await User.find({
        role: PREK_ROLES.AOM,
        _id: { $ne: user._id },
        isActive: true,
        isDeleted: { $ne: true },
        centres: { $in: targetCentres },
      }).select("name username centres");

      if (conflictingAOMs.length > 0) {
        const conflicts = [];
        conflictingAOMs.forEach((u) => {
          const overlap = u.centres.filter((c) => targetCentres.includes(c));
          conflicts.push(`${u.name} (@${u.username}) currently manages: ${overlap.join(", ")}`);
        });
        return res.status(409).json({
          success: false,
          message: `Cannot restore AOM with original centres: Centre allocation conflict. Conflicting assignments: ${conflicts.join("; ")}. Please provide new unassigned centres or reassign existing active AOMs first.`,
          conflictType: "CENTRE_ALLOCATION_CONFLICT",
          conflicts,
        });
      }
    }

    // 3. Conflict Check: If BM, check if cluster already has another active BM; require confirmation to proceed
    const targetClusters =
      req.body.cluster !== undefined || req.body.clusters !== undefined
        ? normalizeClustersList(req.body.cluster, req.body.clusters)
        : normalizeClustersList(user.cluster, user.clusters);

    if (user.role === PREK_ROLES.BM && targetClusters.length > 0 && !isClusterOverlapConfirmed(req.body)) {
      const conflict = await findBmClusterConflicts(targetClusters, user._id);
      if (conflict) {
        return res.status(409).json({
          success: false,
          requiresConfirmation: true,
          conflictType: "CLUSTER_HAS_EXISTING_BM",
          message: conflict.message,
          overlappingClusters: conflict.overlappingClusters,
          conflictingBM: conflict.conflictingBM,
          conflictingBMs: conflict.conflictingBMs,
        });
      }
    }

    // 4. Restore User Account
    user.username = targetUsername;
    user.email = targetEmail;
    user.isDeleted = false;
    user.isActive = true;
    user.deletedAt = null;
    user.deletedBy = null;
    user.centres = targetCentres;
    user.previousCentres = [];
    user.failedLoginAttempts = 0;
    user.isLocked = false;

    await user.save();
    invalidateAuthCacheIds(user._id, user.nationalHead);

    await recordAuditLog({
      req,
      action: "USER_RESTORED",
      entityType: "User",
      entityId: user._id,
      details: {
        restoredUsername: user.username,
        restoredEmail: user.email,
        role: user.role,
        zone: user.zone,
        centres: user.centres,
      },
    });

    return res.status(200).json({
      success: true,
      message: `User '@${user.username}' (${user.role}) has been restored successfully.`,
      data: {
        id: user._id,
        name: user.name,
        username: user.username,
        email: user.email,
        phone: user.phone || "",
        role: user.role,
        zone: user.zone || "",
        zones: normalizeZonesList(user.zone, user.zones),
        cluster: user.cluster || "",
        clusters: normalizeClustersList(user.cluster, user.clusters),
        centres: user.centres,
        isActive: user.isActive,
      },
    });
  } catch (err) {
    console.error("RESTORE USER ERROR:", err);
    return res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * Permission catalog: every permission Central can grant to individual users.
 * Central only.
 */
export const getPermissionCatalog = async (req, res) => {
  if (!isCentralUser(req.user)) {
    return res.status(403).json({
      success: false,
      message: "Only Central administrators can manage user permissions.",
    });
  }
  return res.status(200).json({
    success: true,
    total: PERMISSION_CATALOG.length,
    data: PERMISSION_CATALOG,
  });
};

/**
 * Current permission grants for one user. Central only (users may also view their own).
 */
export const getUserPermissions = async (req, res) => {
  try {
    const { id } = req.params;
    const isSelf = req.user?.id && String(req.user.id) === String(id);
    if (!isCentralUser(req.user) && !isSelf) {
      return res.status(403).json({
        success: false,
        message: "Only Central administrators can view other users' permissions.",
      });
    }
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: `Invalid user ID: '${id}'.` });
    }

    const user = await User.findById(id)
      .select("name username email role permissions permissionsUpdatedAt permissionsUpdatedBy isDeleted")
      .populate("permissionsUpdatedBy", "name username")
      .lean();
    if (!user || user.isDeleted) {
      return res.status(404).json({ success: false, message: "User not found." });
    }

    const isCentralTarget = isCentralUser(user);
    return res.status(200).json({
      success: true,
      data: {
        id: user._id,
        name: user.name,
        username: user.username,
        role: user.role,
        // Central holds every permission by role
        hasAllPermissions: isCentralTarget,
        permissions: isCentralTarget ? [...ALL_PERMISSION_KEYS] : user.permissions || [],
        permissionsUpdatedAt: user.permissionsUpdatedAt || null,
        permissionsUpdatedBy: user.permissionsUpdatedBy || null,
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

/**
 * Grant / revoke permissions for one user. Central only.
 * Body (either form):
 *  - { permissions: [...] }           -> replace the full list (empty array revokes all)
 *  - { grant: [...], revoke: [...] }  -> add and/or remove specific permissions
 */
export const updateUserPermissions = async (req, res) => {
  try {
    if (!isCentralUser(req.user)) {
      return res.status(403).json({
        success: false,
        message: "Only Central administrators can grant or revoke user permissions.",
      });
    }

    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: `Invalid user ID: '${id}'.` });
    }

    const { permissions, grant, revoke } = req.body || {};
    if (permissions === undefined && grant === undefined && revoke === undefined) {
      return res.status(400).json({
        success: false,
        message: "Provide 'permissions' (full list) or 'grant' / 'revoke' arrays.",
      });
    }

    const user = await User.findOne({ _id: id, isDeleted: { $ne: true } });
    if (!user) {
      return res.status(404).json({ success: false, message: "User not found." });
    }
    if (isCentralUser(user)) {
      return res.status(400).json({
        success: false,
        message: "Central administrators already hold every permission by role; nothing to grant.",
      });
    }

    const previous = [...(user.permissions || [])];
    let next;

    if (permissions !== undefined) {
      const sanitized = sanitizePermissions(permissions);
      if (sanitized.error) {
        return res.status(400).json({ success: false, message: sanitized.error, invalid: sanitized.invalid });
      }
      next = sanitized.permissions;
    } else {
      const toGrant = sanitizePermissions(grant);
      if (toGrant.error) {
        return res.status(400).json({ success: false, message: toGrant.error, invalid: toGrant.invalid });
      }
      const toRevoke = sanitizePermissions(revoke);
      if (toRevoke.error) {
        return res.status(400).json({ success: false, message: toRevoke.error, invalid: toRevoke.invalid });
      }
      const set = new Set(previous);
      toGrant.permissions.forEach((p) => set.add(p));
      toRevoke.permissions.forEach((p) => set.delete(p));
      next = Array.from(set);
    }

    user.permissions = next;
    user.permissionsUpdatedAt = new Date();
    user.permissionsUpdatedBy = req.user?.id || null;
    await user.save();

    // Force the user's next request to reload permissions from the database
    invalidateAuthCacheIds(user._id);

    const granted = next.filter((p) => !previous.includes(p));
    const revoked = previous.filter((p) => !next.includes(p));

    await recordAuditLog({
      req,
      action: "USER_PERMISSIONS_UPDATED",
      entityType: "User",
      entityId: user._id,
      details: {
        targetUsername: user.username,
        role: user.role,
        previousPermissions: previous,
        permissions: next,
        granted,
        revoked,
      },
    });

    return res.status(200).json({
      success: true,
      message: `Permissions for ${user.username} updated successfully.`,
      data: {
        id: user._id,
        name: user.name,
        username: user.username,
        role: user.role,
        permissions: next,
        granted,
        revoked,
        permissionsUpdatedAt: user.permissionsUpdatedAt,
      },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};
