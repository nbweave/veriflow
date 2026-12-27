import { describe, expect, it } from "vitest";
import { cmsCredentialRuntimeFailure, cmsPermissionEvidenceFailure } from "./cms-permission-gate";

const now = new Date("2026-07-17T00:00:00.000Z");

describe("CMS permission and credential runtime gate", () => {
  it("accepts pinned current evidence and a fresh active WordPress binding", () => {
    expect(cmsPermissionEvidenceFailure(evidence(), "site-1", now)).toBeNull();
    expect(cmsCredentialRuntimeFailure(credential(), "site-1", now)).toBeNull();
  });

  it.each([
    ["revoked", evidence({ revokedAt: new Date("2026-07-16T00:00:00.000Z") }), "cms_permission_evidence_revoked"],
    ["expired", evidence({ validUntil: now }), "cms_permission_evidence_expired"],
    ["missing scope", evidence({ scope: ["content:publish"] }), "cms_permission_scope_missing"],
    ["wrong site", evidence({ siteId: "site-2" }), "cms_permission_evidence_missing"]
  ])("rejects %s evidence", (_name, value, code) => {
    expect(cmsPermissionEvidenceFailure(value, "site-1", now)).toBe(code);
  });

  it("rejects stale or inactive credentials", () => {
    expect(cmsCredentialRuntimeFailure(credential({ status: "verified" }), "site-1", now)).toBe("cms_credential_not_active");
    expect(cmsCredentialRuntimeFailure(credential({ lastProbedAt: new Date("2026-07-15T00:00:00.000Z") }), "site-1", now))
      .toBe("cms_capability_probe_expired");
  });
});

function evidence(overrides: Record<string, unknown> = {}) {
  return {
    id: "evidence-1",
    siteId: "site-1",
    scope: ["content:publish", "automation:execute"],
    revokedAt: null,
    validUntil: new Date("2027-07-17T00:00:00.000Z"),
    ...overrides
  } as never;
}

function credential(overrides: Record<string, unknown> = {}) {
  return {
    id: "credential-1",
    siteId: "site-1",
    cmsFamily: "wordpress",
    authMethod: "application_password",
    status: "active",
    lastProbeStatus: "verified",
    lastProbedAt: new Date("2026-07-16T23:00:00.000Z"),
    ...overrides
  } as never;
}
