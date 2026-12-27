import { describe, expect, it, vi } from "vitest";
import { PlatformFirstLiveCandidateService } from "./platform-first-live-candidate.service";

describe("PlatformFirstLiveCandidateService", () => {
  it("gives hard blockers priority over numeric scoring and creates no plan record", async () => {
    const prisma = {
      site: { findMany: vi.fn(async () => [{
        id: "site-1", domain: "blocked.test", automationAllowed: true, requiresCaptcha: false, requiresProxy: false, disabledUntil: null,
        accountCredentials: [{ status: "confirmed", confirmedAt: new Date(), secretRef: "opaque", emailAccount: { status: "used", secretRef: "opaque" } }],
        permissionEvidence: [{ scope: ["automation:execute"], registrySource: "operator" }],
        humanGateProvenance: [{ state: "CAPTCHA_SUSPECTED", verificationLevel: "UNVERIFIED", blocksExecution: true, reason: "legacy" }],
        placements: [], platformAccounts: [{ cleanLoginPassed: true }], discoveryRuns: [], jobs: [{ status: "succeeded", purpose: "candidate_test", finalReason: null }]
      }]) },
      adapterPlatformBinding: { findMany: vi.fn(async () => []) }
    };
    const result = await new PlatformFirstLiveCandidateService(prisma as never).rank(5);
    expect(result.status).toBe("NO_SAFE_FIRST_LIVE_CANDIDATE");
    expect(result.winner).toBeNull();
    expect(result.preparedPlan).toBeNull();
    expect(result.nearestExcluded[0]).toMatchObject({ domain: "blocked.test", score: 0, hardBlockers: expect.arrayContaining(["reviewed_exact_adapter_missing"]) });
  });

  it("moves a policy-safe exact-login candidate with missing placement proof into discovery, not a permanent reject", async () => {
    const contract = {
      id: "exact-1", domain: "portalfixturea.test", version: 1, adapterType: "exact", confidence: 1,
      policy: { automationAllowed: true, allowedHosts: ["portalfixturea.test"], humanGates: [] }, capabilities: ["login"], entrypoints: { login: "https://portalfixturea.test/login" }, auth: { kind: "password" },
      loginFlow: { loginUrl: "https://portalfixturea.test/login", emailTarget: { label: "Email" }, passwordTarget: { label: "Password" }, submitTarget: { role: "button", name: "Login" }, successAssertions: [{ kind: "element_visible", value: "dashboard", target: { text: "Dashboard" } }], failureSelectors: [{ cssFallback: ".error" }], captchaStopSelectors: [{ cssFallback: ".captcha" }], allowedHosts: ["portalfixturea.test"], timeoutMs: 1000 },
      flows: {}, successAssertions: { registration: [], login: [{ kind: "element_visible", value: "dashboard", target: { text: "Dashboard" } }], placement: [], publicPage: [] },
      fingerprint: { registrationKind: "unknown", placementKind: "user_profile", publicationKind: "unknown", detectedPaths: { login: "/login" }, formSignature: [], authMarkers: [], frameworkHints: [], networkHints: [] }
    };
    const prisma = {
      site: { findMany: vi.fn(async () => [{
        id: "site-1", domain: "portalfixturea.test", automationAllowed: true, requiresCaptcha: false, requiresProxy: false, disabledUntil: null,
        accountCredentials: [{ status: "confirmed", confirmedAt: new Date(), secretRef: "opaque", emailAccount: { status: "used", secretRef: "opaque" } }],
        permissionEvidence: [{ scope: ["automation:execute"], registrySource: "operator" }], humanGateProvenance: [], placements: [], platformAccounts: [], discoveryRuns: [], jobs: []
      }]) },
      adapterPlatformBinding: { findMany: vi.fn(async () => [{ id: "binding-1", domain: "portalfixturea.test", confidence: 1, adapter: { id: "adapter-1", status: "canary" }, adapterVersion: { id: "version-1", contract }, siteContract: null }]) }
    };
    const result = await new PlatformFirstLiveCandidateService(prisma as never).rank(5);
    expect(result.status).toBe("COMPLETABLE_BY_DISCOVERY");
    expect(result.readyNow).toEqual([]);
    expect(result.completableByDiscovery).toHaveLength(1);
    expect(result.completableByDiscovery[0]).toMatchObject({ domain: "portalfixturea.test", recommendation: "completable_by_discovery", missingContractComponents: ["placement_surface_missing", "placement_assertion_missing", "public_verification_path_missing"], discovery: { eligible: true, mode: "authenticated_read_only" } });
  });

  it("does not select a site whose latest clean-login discovery needs account review", async () => {
    const prisma = {
      site: { findMany: vi.fn(async () => [{
        id: "site-1", domain: "account-review.test", automationAllowed: true, requiresCaptcha: false, requiresProxy: false, disabledUntil: null,
        accountCredentials: [{ status: "confirmed", confirmedAt: new Date(), secretRef: "opaque", emailAccount: { status: "used", secretRef: "opaque" } }],
        permissionEvidence: [{ scope: ["automation:execute"], registrySource: "operator" }], humanGateProvenance: [], placements: [], platformAccounts: [],
        discoveryRuns: [{ status: "HUMAN_REQUIRED", failureCategory: "login_failed" }], jobs: []
      }]) },
      adapterPlatformBinding: { findMany: vi.fn(async () => []) }
    };
    const result = await new PlatformFirstLiveCandidateService(prisma as never).rank(5);
    expect(result.completableByDiscovery).toEqual([]);
    expect(result.nearestExcluded[0]).toMatchObject({ domain: "account-review.test", hardBlockers: expect.arrayContaining(["existing_account_login_requires_review"]) });
  });
});
