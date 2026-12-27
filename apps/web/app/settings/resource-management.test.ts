import { describe, expect, it } from "vitest";
import { canManageOperationalResources, isPlacementAllowedUse, isPlacementPool } from "./resource-management";

describe("settings operational-resource permissions", () => {
  it("keeps operator and viewer read-only", () => {
    expect(canManageOperationalResources("admin")).toBe(true);
    expect(canManageOperationalResources("operator")).toBe(false);
    expect(canManageOperationalResources("viewer")).toBe(false);
  });

  it("requires active placement use for an available pool", () => {
    expect(isPlacementPool({ status: "active", allowedUse: "placement" })).toBe(true);
    expect(isPlacementPool({ status: "disabled", allowedUse: "placement" })).toBe(false);
    expect(isPlacementPool({ status: "active", allowedUse: "preflight" })).toBe(false);
  });

  it("recognizes legacy tokenized placement scopes", () => {
    expect(isPlacementAllowedUse("automation,preflight,placement")).toBe(true);
    expect(isPlacementAllowedUse("preflight; production_placement")).toBe(true);
    expect(isPlacementAllowedUse("preflight site_intake")).toBe(false);
  });
});
