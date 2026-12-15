import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { PREK_ROLES, normalizePrekRole, canRoleCloseIncident } from "../Utils/prekConstants.js";
import { buildQueryWithRole, getUserScope } from "../Utils/roleResolver.js";
import {
  PERMISSIONS,
  ALL_PERMISSION_KEYS,
  canPerform,
  canUserCloseIncident,
  getCentralTargetBlock,
  sanitizePermissions,
} from "../Utils/permissions.js";

const req = (user, query = {}) => ({ user, query });

describe("Feedback Team role", () => {
  it("normalizes Feedback Team aliases", () => {
    for (const alias of ["Feedback Team", "feedback team", "feedback_team", "FeedbackTeam", "feedback"]) {
      assert.equal(normalizePrekRole(alias), PREK_ROLES.FEEDBACK_TEAM);
    }
  });

  it("is centre-scoped, not national", () => {
    const scope = getUserScope(req({ role: "Feedback Team", zone: "West", centres: ["Pune Centre"] }));
    assert.equal(scope.isFeedbackTeam, true);
    assert.equal(scope.isCentreScoped, true);
    assert.equal(scope.isNational, false);
    assert.equal(scope.isAOM, false);
  });

  it("only sees incidents for assigned centres", () => {
    const filter = buildQueryWithRole(req({ role: "Feedback Team", centres: ["Pune Centre", "Mumbai Centre"] }));
    assert.deepEqual(filter, { centreName: { $in: ["Pune Centre", "Mumbai Centre"] } });
  });

  it("fails closed with no assigned centres", () => {
    const filter = buildQueryWithRole(req({ role: "Feedback Team", centres: [] }));
    assert.deepEqual(filter, { centreName: { $in: [] } });
  });

  it("cannot escape scope via query params", () => {
    const filter = buildQueryWithRole(
      req({ role: "Feedback Team", centres: ["Pune Centre"] }, { centreName: "Delhi Centre", zone: "North" })
    );
    assert.ok(filter.$and, "query params must be AND-ed with the centre scope");
    assert.deepEqual(filter.$and[0], { centreName: { $in: ["Pune Centre"] } });
  });

  it("cannot close incidents of any severity by default", () => {
    for (const sev of ["Low", "Medium", "High", "Critical"]) {
      assert.equal(canRoleCloseIncident(PREK_ROLES.FEEDBACK_TEAM, sev), false);
      assert.equal(canUserCloseIncident({ role: "Feedback Team", permissions: [] }, sev), false);
    }
  });
});

describe("Per-user permission grants", () => {
  it("Central can do everything without explicit grants", () => {
    for (const key of ALL_PERMISSION_KEYS) {
      assert.equal(canPerform({ role: "Central" }, key), true);
      assert.equal(canPerform({ role: "superAdmin" }, key), true);
    }
  });

  it("other roles need an explicit grant", () => {
    const bm = { role: "BM", permissions: [PERMISSIONS.USERS_CREATE] };
    assert.equal(canPerform(bm, PERMISSIONS.USERS_CREATE), true);
    assert.equal(canPerform(bm, PERMISSIONS.USERS_DELETE), false);
    assert.equal(canPerform({ role: "National Head" }, PERMISSIONS.INCIDENTS_DELETE), false);
  });

  it("data.view_all widens any role to national scope", () => {
    const user = { role: "AOM", centres: ["Pune Centre"], permissions: [PERMISSIONS.DATA_VIEW_ALL] };
    assert.equal(getUserScope(req(user)).isNational, true);
    assert.deepEqual(buildQueryWithRole(req(user)), {});
  });

  it("without data.view_all, scope is unchanged", () => {
    const user = { role: "AOM", centres: ["Pune Centre"], permissions: [PERMISSIONS.USERS_VIEW] };
    assert.equal(getUserScope(req(user)).isNational, false);
    assert.deepEqual(buildQueryWithRole(req(user)), { centreName: { $in: ["Pune Centre"] } });
  });

  it("incidents.close_any overrides the escalation-matrix closure rule", () => {
    const aom = { role: "AOM", permissions: [PERMISSIONS.INCIDENTS_CLOSE_ANY] };
    assert.equal(canUserCloseIncident(aom, "Critical"), true);
    assert.equal(canUserCloseIncident({ role: "AOM", permissions: [] }, "Critical"), false);
    assert.equal(canUserCloseIncident({ role: "AOM", permissions: [] }, "Low"), true);
  });

  it("validates permission keys", () => {
    assert.deepEqual(sanitizePermissions(["USERS.VIEW", " users.view ", "zones.manage"]).permissions, [
      "users.view",
      "zones.manage",
    ]);
    assert.deepEqual(sanitizePermissions("users.view, audit_logs.view").permissions, ["users.view", "audit_logs.view"]);
    const bad = sanitizePermissions(["users.view", "make.me.admin"]);
    assert.ok(bad.error);
    assert.deepEqual(bad.invalid, ["make.me.admin"]);
  });

  it("delegated users can never act on Central accounts", () => {
    const delegated = { role: "RSO", permissions: [PERMISSIONS.USERS_UPDATE] };
    assert.ok(getCentralTargetBlock(delegated, { role: "Central" }));
    assert.equal(getCentralTargetBlock(delegated, { role: "BM" }), null);
    assert.equal(getCentralTargetBlock({ role: "Central" }, { role: "Central" }), null);
  });
});
