import { describe, expect, it, vi } from "vitest";
import { discoveryStatusAfterCleanLogin, platformDiscoveryApprovalHash, PlatformAuthenticatedReadonlyDiscoveryService, guardAuthenticatedReadonlyControl, guardAuthenticatedReadonlyRequest } from "./platform-authenticated-readonly-discovery.service";

const contract = { id: "c", domain: "portalfixturea.test", version: 1, adapterType: "exact", confidence: 1, policy: { automationAllowed: true, allowedHosts: ["portalfixturea.test"], humanGates: [] }, capabilities: ["login"], entrypoints: { login: "https://portalfixturea.test/user" }, auth: { kind: "password" }, loginFlow: { loginUrl: "https://portalfixturea.test/user", emailTarget: { label: "Email" }, passwordTarget: { label: "Password" }, submitTarget: { role: "button", name: "Login" }, successAssertions: [{ kind: "visible_text", value: "Dashboard" }], failureSelectors: [{ text: "Error" }], captchaStopSelectors: [{ text: "Captcha" }], allowedHosts: ["portalfixturea.test"] }, flows: {}, successAssertions: { registration: [], login: [{ kind: "visible_text", value: "Dashboard" }], placement: [], publicPage: [] }, fingerprint: { registrationKind: "unknown", placementKind: "user_profile", publicationKind: "unknown", detectedPaths: { login: "/user" }, formSignature: [], authMarkers: [], frameworkHints: [], networkHints: [] } };
const releaseSha = "a".repeat(40);
const reviewedEnvelope = { id: "envelope-1", adapterVersionId: "version-1", status: "REVIEWED", envelopeVersion: 1, envelopeHash: "envelope-hash", allowedMethod: "POST", allowedHost: "portalfixturea.test", allowedPath: "/user", maxPostCount: 1, allowedBeforeAssertionOnly: true, expectedSubmitEvidenceHash: "submit-evidence", loginAssertionId: "login-assertion", provenance: {} };

function service(flags: Record<string, boolean> = {}, overrides: { approval?: unknown; plan?: Record<string, unknown>; adapter?: Record<string, unknown>; envelope?: unknown } = {}) {
  let approval = overrides.approval;
  const prisma = {
    platformDiscoveryPlan: { findUnique: vi.fn(async () => ({ id: "plan-1", planHash: "hash", siteId: "site-1", siteAccountCredentialId: "account-1", sourceAdapterId: "adapter-1", sourceAdapterVersionId: "version-1", mode: "authenticated_read_only", maxWallTimeSeconds: 60, maxCostUsd: 0.01, maxRetries: 0, maxAccounts: 1, status: "DISCOVERY_PREPARED_NOT_APPROVED", approvedUrls: ["https://portalfixturea.test/user"], completion: { policyAllowed: true }, site: { domain: "portalfixturea.test" }, siteAccountCredential: { id: "account-1", status: "confirmed", confirmedAt: new Date(), secretRef: "opaque", emailAccount: { status: "used", secretRef: "opaque" } }, ...overrides.plan })) },
    adapterVersion: { findUnique: vi.fn(async () => ({ id: "version-1", contract, adapter: { id: "adapter-1", type: "exact", status: "canary" }, ...overrides.adapter })) },
    loginMutationEnvelope: { findFirst: vi.fn(async () => overrides.envelope ?? null), findUnique: vi.fn(async () => null), create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: "envelope-1", ...data })) },
    platformDiscoveryApproval: {
      findFirst: vi.fn(async () => approval ?? null),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        approval = { id: "approval-1", ...data };
        return { id: "approval-1", createdAt: new Date("2026-08-05T00:00:00.000Z"), ...data };
      })
    }
  };
  const flagsService = { enabled: vi.fn((name: string) => flags[name] ?? false) };
  return { instance: new PlatformAuthenticatedReadonlyDiscoveryService(prisma as never, flagsService as never, { get: vi.fn((name: string) => name === "VERIFLOW_BUILD_SHA" ? releaseSha : name === "PLATFORM_ARTIFACTS_DIR" ? process.cwd() : undefined) } as never), prisma, flagsService };
}

describe("PlatformAuthenticatedReadonlyDiscoveryService", () => {
  it("has no API-local browser start method after the M1 ownership cutover", () => {
    expect("start" in PlatformAuthenticatedReadonlyDiscoveryService.prototype).toBe(false);
  });
  it("blocks mutation, unsafe controls, invented and external navigation deterministically", () => {
    expect(guardAuthenticatedReadonlyRequest("POST", "https://portalfixturea.test/user", "portalfixturea.test")).toBe("mutation_request_blocked");
    expect(guardAuthenticatedReadonlyRequest("GET", "https://elsewhere.test/user", "portalfixturea.test")).toBe("external_navigation_blocked");
    expect(guardAuthenticatedReadonlyRequest("GET", "https://portalfixturea.test/observed", "portalfixturea.test")).toBeNull();
    expect(guardAuthenticatedReadonlyControl("Save profile")).toBe("mutation_control_blocked");
    expect(guardAuthenticatedReadonlyControl("Observed profile link")).toBeNull();
    expect(guardAuthenticatedReadonlyRequest("OPTIONS", "https://portalfixturea.test/observed", "portalfixturea.test")).toBe("unsupported_method_blocked");
  });
  it("rejects mismatched, expired, or consumed approvals without creating a run", async () => {
    const approval = { id: "approval", approvalHash: "approved", planHash: "wrong", approvedMode: "authenticated_read_only", approvedDomain: "portalfixturea.test", approvedUrls: ["https://portalfixturea.test/user"], accountReference: "account-1", maxWallTimeSeconds: 60, maxCostUsd: 0.01, retries: 0, releaseSha: "release" };
    const { instance, prisma } = service({ AUTHENTICATED_READONLY_DISCOVERY: true }, { approval });
    const result = await instance.preflight("plan-1");
    expect(result.approvalRequired).toBe(true);
    expect(result.approvalMatchesPlan).toBe(false);
    expect((prisma as Record<string, unknown>).platformDiscoveryRun).toBeUndefined();
  });
  it("queries approval as unexpired and unused, and never exposes secret references", async () => {
    const { instance, prisma } = service({ AUTHENTICATED_READONLY_DISCOVERY: true });
    const result = await instance.preflight("plan-1");
    expect(prisma.platformDiscoveryApproval.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ status: "APPROVED_NOT_STARTED", expiresAt: { gt: expect.any(Date) }, runs: { none: {} } }) }));
    expect(JSON.stringify(result)).not.toContain("opaque");
    expect(result.guardrails.noOpenAi).toBe(true);
    expect(result.checks.maxWallTime).toBe(true);
    expect(result.checks.maxCost).toBe(true);
    expect(result.checks.retries).toBe(true);
  });
  it("blocks an unconfirmed account or a missing exact adapter before execution", async () => {
    const unconfirmed = service({ AUTHENTICATED_READONLY_DISCOVERY: true }, { plan: { siteAccountCredential: { id: "account-1", status: "allocated", confirmedAt: null, secretRef: "opaque", emailAccount: { status: "used", secretRef: "opaque" } } } });
    expect((await unconfirmed.instance.preflight("plan-1")).checks.accountReady).toBe(false);
    const missingAdapter = service({ AUTHENTICATED_READONLY_DISCOVERY: true }, { adapter: { adapter: { id: "adapter-1", type: "family", status: "canary" } } });
    expect((await missingAdapter.instance.preflight("plan-1")).checks.exactReviewedLoginAdapter).toBe(false);
  });
  it("stops before authenticated inspection when clean-login assertion fails", () => {
    expect(discoveryStatusAfterCleanLogin(false)).toBe("FAILED_RUNTIME");
    expect(discoveryStatusAfterCleanLogin(true)).toBe("AUTHENTICATED_INSPECTION");
  });
  it("refuses an approval until the exact login mutation envelope is reviewed", async () => {
    const { instance, prisma } = service();
    await expect(instance.createApproval({ planId: "plan-1", approvedBy: "operator-phase10d", expiresInMinutes: 30 })).rejects.toThrow("LOGIN_MUTATION_ENVELOPE_NEEDS_REVIEW");
    expect(prisma.platformDiscoveryApproval.create).not.toHaveBeenCalled();
    expect((prisma as Record<string, unknown>).platformDiscoveryRun).toBeUndefined();
  });
  it("persists the exact non-null submit evidence and adapter version in a discovery approval", async () => {
    const { instance, prisma } = service({}, { envelope: reviewedEnvelope });
    await instance.createApproval({ planId: "plan-1", approvedBy: "operator-phase10d", expiresInMinutes: 30 });
    expect(prisma.platformDiscoveryApproval.create).toHaveBeenCalledWith({ data: expect.objectContaining({
      loginMutationEnvelopeId: "envelope-1", loginMutationAdapterVersionId: "version-1", loginMutationSubmitEvidenceHash: "submit-evidence"
    }) });
  });
  it("rejects an incomplete legacy discovery approval whose submit hash is null", async () => {
    const approval = { id: "approval", approvalHash: "legacy", planHash: "hash", approvedMode: "authenticated_read_only", approvedDomain: "portalfixturea.test", approvedUrls: ["https://portalfixturea.test/user"], accountReference: "account-1", maxWallTimeSeconds: 60, maxCostUsd: 0.01, retries: 0, maxAccounts: 1, oneShot: true, releaseSha, expiresAt: new Date("2099-01-01"), approvedBy: "operator", loginMutationEnvelopeId: "envelope-1", loginMutationEnvelopeVersion: 1, loginMutationEnvelopeHash: "envelope-hash", loginMutationAdapterVersionId: "version-1", loginMutationMaxPostCount: 1, loginMutationAllowedPath: "/user", loginMutationSubmitEvidenceHash: null };
    const { instance } = service({}, { approval, envelope: reviewedEnvelope });
    await expect(instance.preflight("plan-1")).resolves.toMatchObject({ approvalMatchesPlan: false, approvalRequired: true });
  });
  it("approval hashes bind plan, release, account, limits, expiry, and one-shot semantics", () => {
    const common = { planId: "p", planHash: "h", releaseSha: "r", domain: "example.test", approvedUrls: ["https://example.test/user"], mode: "authenticated_read_only", accountReference: "a", maxWallTimeSeconds: 60, maxCostUsd: 0.01, retries: 0, maxAccounts: 1, expiresAt: "2026-08-05T00:30:00.000Z", oneShot: true, approvedBy: "operator", loginMutationEnvelopeId: "envelope", loginMutationEnvelopeVersion: 1, loginMutationEnvelopeHash: "envelope-hash", loginMutationAdapterVersionId: "version", loginMutationMaxPostCount: 1, loginMutationAllowedPath: "/user", loginMutationSubmitEvidenceHash: "submit" };
    expect(platformDiscoveryApprovalHash(common)).not.toBe(platformDiscoveryApprovalHash({ ...common, maxAccounts: 2 }));
    expect(platformDiscoveryApprovalHash(common)).not.toBe(platformDiscoveryApprovalHash({ ...common, releaseSha: "other" }));
    expect(platformDiscoveryApprovalHash(common)).not.toBe(platformDiscoveryApprovalHash({ ...common, loginMutationSubmitEvidenceHash: "changed" }));
  });
});
