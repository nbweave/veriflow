import { describe, expect, it, vi } from "vitest";
import {
  allowsConveyorReadonlyResearch,
  CONVEYOR_BROWSER_RESEARCH_LIMITS,
  CONVEYOR_HTTP_RESEARCH_LIMITS,
  PlatformConveyorReadonlyResearchAuthority
} from "./platform-conveyor-readonly-research-authority";

describe("conveyor-scoped read-only research authority", () => {
  it("authorizes anonymous read-only research with zero registration authority", async () => {
    const authority = await service(attempt({
      conveyor: { policy: { ...policy(), executionScope: "ANONYMOUS_READONLY_RESEARCH", maxRegistrationSubmissions: 0, maxPlacementMutations: 0 } }
    })).authorize(authorityInput());

    expect(allowsConveyorReadonlyResearch(authority, "BROWSER", { siteId: "site-1", ...CONVEYOR_BROWSER_RESEARCH_LIMITS })).toBe(true);
  });

  it("authorizes a confirmed existing-account readonly-discovery member with zero placement mutations", async () => {
    const authority = await service(attempt({
      site: { accountCredentials: [{ id: "credential-1", status: "confirmed" }] },
      conveyor: { policy: readonlyPolicy() }
    })).authorize(authorityInput());

    expect(allowsConveyorReadonlyResearch(authority, "HTTP", { siteId: "site-1", ...CONVEYOR_HTTP_RESEARCH_LIMITS })).toBe(true);
  });

  it.each([
    ["readonly scope with a mutation budget", { site: { accountCredentials: [{ id: "credential-1", status: "confirmed" }] }, conveyor: { policy: { ...readonlyPolicy(), maxPlacementMutations: 1 } } }],
    ["FULL_FLOW with no mutation budget", { conveyor: { policy: { ...policy(), executionScope: "FULL_FLOW", maxPlacementMutations: 0 } } }],
    ["readonly scope without an account binding", { site: { accountCredentials: [{ id: "credential-1", status: "confirmed" }] }, conveyor: { policy: { ...readonlyPolicy(), existingAccountsByDomain: {} } } }],
    ["readonly scope without a confirmed credential", { site: { accountCredentials: [{ id: "credential-1", status: "allocated" }] }, conveyor: { policy: readonlyPolicy() } }],
    ["readonly scope with a CAPTCHA budget", { site: { accountCredentials: [{ id: "credential-1", status: "confirmed" }] }, conveyor: { policy: { ...readonlyPolicy(), captchaSolves: 1 } } }],
    ["readonly scope with concurrent execution", { site: { accountCredentials: [{ id: "credential-1", status: "confirmed" }] }, conveyor: { concurrency: 2, policy: { ...readonlyPolicy(), concurrency: 2 } } }]
  ])("rejects %s", async (_label, overrides) => {
    await expect(service(attempt(overrides)).authorize(authorityInput()))
      .rejects.toMatchObject({ code: "READONLY_RESEARCH_NOT_AUTHORIZED" });
  });

  it("authorizes only the exact running UNKNOWN member and fixed SiteIntelligence budgets", async () => {
    const authority = await service(attempt()).authorize(authorityInput());

    expect(allowsConveyorReadonlyResearch(authority, "HTTP", { siteId: "site-1", ...CONVEYOR_HTTP_RESEARCH_LIMITS })).toBe(true);
    expect(allowsConveyorReadonlyResearch(authority, "BROWSER", { siteId: "site-1", ...CONVEYOR_BROWSER_RESEARCH_LIMITS })).toBe(true);
    expect(allowsConveyorReadonlyResearch(authority, "HTTP", { siteId: "site-2", ...CONVEYOR_HTTP_RESEARCH_LIMITS })).toBe(false);
    expect(allowsConveyorReadonlyResearch(authority, "HTTP", { siteId: "site-1", maxPages: 4, maxRequests: 9 })).toBe(false);
    expect(allowsConveyorReadonlyResearch(authority, "MUTATION" as never, { siteId: "site-1", ...CONVEYOR_BROWSER_RESEARCH_LIMITS })).toBe(false);
    expect(JSON.stringify(authority)).toBe("{}");
  });

  it.each([
    ["wrong domain", { domain: "other.test" }],
    ["wrong cohort", { conveyorId: "conveyor-2" }],
    ["wrong site", { siteId: "site-2" }],
    ["terminal attempt", { status: "TERMINAL" }],
    ["known route", { route: "KNOWN" }],
    ["stopped cohort", { conveyor: { status: "STOPPED" } }],
    ["stop-requested cohort", { conveyor: { status: "STOP_REQUESTED" } }]
  ])("rejects %s", async (_label, overrides) => {
    await expect(service(attempt(overrides)).authorize(authorityInput()))
      .rejects.toMatchObject({ code: "READONLY_RESEARCH_NOT_AUTHORIZED" });
  });

  it("keeps CAPTCHA as a bounded execution capability during read-only research", async () => {
    await expect(service(attempt({ site: { requiresCaptcha: true } })).authorize(authorityInput())).resolves.toBeDefined();
  });

  it.each([
    ["missing mutation evidence", { permissionEvidenceId: "evidence-other" }],
    ["revoked mutation evidence", { permissionEvidence: { revokedAt: new Date() } }],
    ["mutation-unadmitted site", { site: { automationAllowed: false } }]
  ])("keeps read-only exploration independent from %s", async (_label, overrides) => {
    await expect(service(attempt(overrides)).authorize(authorityInput())).resolves.toBeDefined();
  });

  it("rejects a forged plain object for every supported research purpose", () => {
    expect(allowsConveyorReadonlyResearch({}, "HTTP", { siteId: "site-1", ...CONVEYOR_HTTP_RESEARCH_LIMITS })).toBe(false);
    expect(allowsConveyorReadonlyResearch({}, "BROWSER", { siteId: "site-1", ...CONVEYOR_BROWSER_RESEARCH_LIMITS })).toBe(false);
  });
});

function service(value: ReturnType<typeof attempt>) {
  return new PlatformConveyorReadonlyResearchAuthority({ placementConveyorAttempt: { findUnique: vi.fn(async () => value) } } as never);
}

function attempt(overrides: Record<string, unknown> = {}) {
  const base = {
    id: "attempt-1", conveyorId: "conveyor-1", status: "RUNNING", route: "UNKNOWN", domain: "example.test", siteId: "site-1", permissionEvidenceId: "evidence-1",
    site: { id: "site-1", domain: "example.test", url: "https://example.test", status: "candidate", automationAllowed: true, requiresCaptcha: false, requiresProxy: false, disabledUntil: null, permissionSource: "public-registration-reviewed: operator evidence", humanGateProvenance: [] },
    permissionEvidence: { id: "evidence-1", siteId: "site-1", scope: ["content:publish", "automation:execute"], revokedAt: null, validUntil: null },
    conveyor: { status: "RUNNING", concurrency: 1, targetLinkId: "target-1", policy: policy() }
  };
  return deepMerge(base, overrides);
}

function policy() {
  return {
    schemaVersion: "placement-conveyor-policy-v1", targetLinkId: "target-1",
    mutationPermission: { evidenceIdsByDomain: { "example.test": "evidence-1" } },
    captchaSolves: 0, perDomainAiBudgetUsd: 1.15, maxRegistrationSubmissions: 2, maxPlacementMutations: 1, concurrency: 1,
    admission: { automationAllowed: true, structuredPermissionEvidence: true, captchaAbsent: true }
  };
}

function readonlyPolicy() {
  return {
    ...policy(),
    executionScope: "EXISTING_ACCOUNT_READONLY_DISCOVERY",
    maxPlacementMutations: 0,
    existingAccountsByDomain: {
      "example.test": {
        credentialId: "credential-1",
        loginEntrypoint: "https://example.test/login",
        loginIdentifierRef: "EMAIL",
        placementHint: { historicalEvidenceRef: "confirmed-account", accountLineage: "ACCOUNT_LINEAGE_UNKNOWN", allowCurrentDiscovery: true }
      }
    }
  };
}

function authorityInput() { return { conveyorId: "conveyor-1", attemptId: "attempt-1", siteId: "site-1", domain: "example.test" }; }

function deepMerge(base: Record<string, unknown>, overrides: Record<string, unknown>): Record<string, unknown> {
  const value: Record<string, unknown> = { ...base, ...overrides };
  for (const key of ["site", "permissionEvidence", "conveyor"] as const) {
    if (overrides[key] && typeof overrides[key] === "object") value[key] = { ...(base[key] as object), ...(overrides[key] as object) };
  }
  return value;
}
