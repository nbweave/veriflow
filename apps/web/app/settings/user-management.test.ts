import { describe, expect, it } from "vitest";
import { canAssignAdminRole, canManageSettingsUsers } from "./user-management";

describe("settings user-management permissions", () => {
  it("keeps operator and viewer read-only", () => {
    expect(canManageSettingsUsers("admin")).toBe(true);
    expect(canManageSettingsUsers("operator")).toBe(false);
    expect(canManageSettingsUsers("viewer")).toBe(false);
    expect(canManageSettingsUsers(undefined)).toBe(false);
  });

  it("allows admin assignment only after TOTP is configured and enabled", () => {
    expect(canAssignAdminRole({ totpConfigured: true, totpEnabled: true })).toBe(true);
    expect(canAssignAdminRole({ totpConfigured: true, totpEnabled: false })).toBe(false);
    expect(canAssignAdminRole({ totpConfigured: false, totpEnabled: true })).toBe(false);
  });
});
