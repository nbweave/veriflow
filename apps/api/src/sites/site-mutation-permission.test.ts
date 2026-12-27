import { describe, expect, it } from "vitest";
import {
  PENDING_CANDIDATE_PERMISSION_SOURCE,
  SITE_MUTATION_PERMISSION_ERROR,
  hasExplicitSiteMutationPermission,
  siteMutationPermissionFailure
} from "./site-mutation-permission";

describe("site mutation permission", () => {
  it.each([
    undefined,
    null,
    "",
    "   ",
    PENDING_CANDIDATE_PERMISSION_SOURCE,
    "Linkbuilding workbook: no-LegacyTemplate Playwright smoke candidate.",
    "Legacy LegacyRunner package metadata",
    "strict_runnable_audit",
    "imported from workbook",
    "no",
    "approved: controlled public pilot on 2026-07-16",
    "User-approved controlled public pilot on 2026-07-16",
    "Operator-approved submit candidate from linkbuilding workbook.",
    "Owner-approved: example.com",
    "Client-approved pilot",
    "terms-approved: https://site.example/automation-policy",
    "owned",
    "owned:",
    "owned:   ",
    "synthetic ",
    "site-owner-approved:"
  ])(
    "rejects missing or pending permission evidence: %s",
    (permissionSource) => {
      expect(hasExplicitSiteMutationPermission({ permissionSource })).toBe(false);
      expect(siteMutationPermissionFailure({ permissionSource })).toBe(SITE_MUTATION_PERMISSION_ERROR);
    }
  );

  it.each([
    "owned: internal MVP2 smoke harness",
    "synthetic: scale soak harness site.",
    "site-owner-approved: example.com owner consent dated 2026-07-16",
    "written-permission: agreement reference AL-42",
    "terms-permit-automation: https://site.example/automation-policy",
    "public-registration-reviewed: https://site.example/register"
  ])("accepts ownership or third-party permission evidence: %s", (permissionSource) => {
    const site = { permissionSource };
    expect(hasExplicitSiteMutationPermission(site)).toBe(true);
    expect(siteMutationPermissionFailure(site)).toBeNull();
  });
});
