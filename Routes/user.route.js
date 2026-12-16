import express from 'express';
import multer from 'multer';
import {
  createUser,
  bulkImportRSO,
  bulkImportBM,
  bulkImportAOM,
  bulkImportFeedbackTeam,
  getUsers,
  getDeletedUsers,
  updateUser,
  softDeleteUser,
  restoreUser,
  unlockUser,
  adminResetPassword,
  toggleUserActivation,
  refreshTokenHandler,
  logoutUser,
  getPermissionCatalog,
  getUserPermissions,
  updateUserPermissions,
} from '../Controllers/User.Controller.js';
import authenticateUser from '../Middleware/authMiddleware.js';

const router = express.Router();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
});

// Refresh token & logout endpoints available on /api
router.post("/refresh-token", refreshTokenHandler);
router.post("/logout", logoutUser);

// FR-1.4 / Lifecycle: List Trashed / Deleted Users (Central & National Head)
router.get("/users/deleted", authenticateUser, getDeletedUsers);

// FR-1.4: User Provisioning (Central Admin Only)
router.post("/users", authenticateUser, createUser);

// FR-1.4: Bulk Import RSOs via Excel/CSV or JSON (Central Admin Only)
router.post("/users/bulk-import-rso", authenticateUser, upload.single("file"), bulkImportRSO);

// FR-1.4: Bulk Import BMs via Excel/CSV or JSON (Central Admin Only)
router.post("/users/bulk-import-bm", authenticateUser, upload.single("file"), bulkImportBM);

// FR-1.4: Bulk Import AOMs via Excel/CSV or JSON (Central Admin Only)
router.post("/users/bulk-import-aom", authenticateUser, upload.single("file"), bulkImportAOM);

// Bulk Import Feedback Team members via Excel/CSV or JSON (Central Admin, or 'users.bulk_import' grant)
router.post("/users/bulk-import-feedback-team", authenticateUser, upload.single("file"), bulkImportFeedbackTeam);

// FR-1.4: List Users (Central & National Head)
router.get("/users", authenticateUser, getUsers);

// FR-1.4: Update User Assignment (Role, Zone, Cluster, Centres)
router.put("/users/:id", authenticateUser, updateUser);

// FR-1.4 / Lifecycle: Soft Delete User Account (Central Admin Only)
router.delete("/users/:id", authenticateUser, softDeleteUser);

// FR-1.4 / Lifecycle: Restore Soft-Deleted User Account (Central Admin Only)
router.put("/users/:id/restore", authenticateUser, restoreUser);

// FR-1.6: Administrator Unlock Account
router.put("/users/:id/unlock", authenticateUser, unlockUser);

// FR-1.4: Administrator Password Reset by User ID
router.put("/users/:id/reset-password", authenticateUser, adminResetPassword);

// FR-1.4: Activate / Deactivate Account
router.put("/users/:id/status", authenticateUser, toggleUserActivation);

// Per-user permission grants (Central Admin Only)
router.get("/permissions", authenticateUser, getPermissionCatalog);
router.get("/users/:id/permissions", authenticateUser, getUserPermissions);
router.put("/users/:id/permissions", authenticateUser, updateUserPermissions);

export default router;

