import mongoose from "mongoose";
import { dbConnections } from "../Database/db.js";
import { PREK_ROLES, normalizePrekRole } from "../Utils/prekConstants.js";
import { ALL_PERMISSION_KEYS } from "../Utils/permissions.js";

/**
 * Pre-K Portal User Schema (BRD v1.1 Section 5 & Section 6.1)
 * Enforces role-based access control for 5 roles:
 * - Area Operations Manager (AOM) (~60 users)
 * - Business Manager (BM) (~25 users)
 * - Regional Safety Officer (RSO) (~4 users)
 * - National Head (~3 users)
 * - Central (All-Activity Admin) (~2 users)
 * - Feedback Team (scoped to assigned centre(s); a centre may have several)
 *
 * `permissions` holds extra capabilities granted per user by Central (see Utils/permissions.js).
 */
const userSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: true,
      trim: true,
    },
    username: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      index: true,
    },
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      index: true,
    },
    phone: {
      type: String,
      trim: true,
    },
    password: {
      type: String,
      required: true,
    },
    role: {
      type: String,
      required: true,
      enum: [
        PREK_ROLES.AOM,
        PREK_ROLES.BM,
        PREK_ROLES.RSO,
        PREK_ROLES.NATIONAL_HEAD,
        PREK_ROLES.CENTRAL,
        PREK_ROLES.FEEDBACK_TEAM,
      ],
      set: (val) => normalizePrekRole(val) || val,
      index: true,
    },
    zone: {
      type: String,
      trim: true,
      index: true, // Primary/legacy single zone ("North", "South", "East", "West", "Central")
    },
    zones: [
      {
        type: String,
        trim: true, // Supports multi-zone assignment for RSOs
      },
    ],
    nationalHead: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null, // Assigned National Head overseeing an RSO
      index: true,
    },
    cluster: {
      type: String,
      trim: true, // Primary/legacy single Business Manager cluster
      index: true,
    },
    clusters: [
      {
        type: String,
        trim: true, // Supports multi-cluster assignment for BMs
      },
    ],
    centres: [
      {
        type: String,
        trim: true,
      },
    ],
    isActive: {
      type: Boolean,
      default: true,
    },
    // Extra permissions granted to this user by Central (on top of their role)
    permissions: {
      type: [{ type: String, enum: ALL_PERMISSION_KEYS }],
      default: [],
    },
    permissionsUpdatedAt: {
      type: Date,
      default: null,
    },
    permissionsUpdatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    // FR-1.6: Account Lockout Fields
    failedLoginAttempts: {
      type: Number,
      default: 0,
    },
    isLocked: {
      type: Boolean,
      default: false,
    },
    lockUntil: {
      type: Date,
      default: null,
    },
    lastLoginAt: {
      type: Date,
    },
    // Refresh Token Management (30 days validity)
    refreshToken: {
      type: String,
      default: null,
    },
    refreshTokenExpiresAt: {
      type: Date,
      default: null,
    },
    // Soft Delete & Personnel Lifecycle Management
    isDeleted: {
      type: Boolean,
      default: false,
      index: true,
    },
    deletedAt: {
      type: Date,
      default: null,
    },
    deletedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    originalUsername: {
      type: String,
      trim: true,
    },
    originalEmail: {
      type: String,
      trim: true,
    },
    previousCentres: [
      {
        type: String,
        trim: true,
      },
    ],
  },
  {
    timestamps: true,
    versionKey: false,
  }
);

userSchema.index({ role: 1, zone: 1 });
userSchema.index({ role: 1, zones: 1 });
userSchema.index({ role: 1, nationalHead: 1 });
userSchema.index({ role: 1, cluster: 1 });
userSchema.index({ role: 1, clusters: 1 });

const User = mongoose.models.User || mongoose.model("User", userSchema);

export default User;

