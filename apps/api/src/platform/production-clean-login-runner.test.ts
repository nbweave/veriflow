import { describe, expect, it, vi } from "vitest";
import { cleanLoginApprovalHash, ProductionCleanLoginRunner } from "./production-clean-login-runner";
import { PlatformDslRuntime } from "./platform-dsl-runtime";

describe("ProductionCleanLoginRunner", () => {
  const releaseSha = "a".repeat(40);
  it("cannot create a run, browser, registration or placement work while a production flag is false", async () => {
    const runner = new ProductionCleanLoginRunner({} as never, { enabled: vi.fn(() => false) } as never, { createRun: vi.fn() } as never, { get: vi.fn(() => "") } as never);
    await expect(runner.execute({ approvalId: "approval-1" })).rejects.toThrow("execution_disabled");
    expect((runner as any).runs.createRun).not.toHaveBeenCalled();
  });
  it("hashes every immutable approval field", () => {
    const input = { siteId: "site", credentialId: "credential", adapterId: "adapter", adapterVersionId: "version", approvedByUserId: "user", expiresAt: new Date("2026-08-04T00:00:00Z"), policyReference: "https://site.test/policy", maxBudgetUsd: 1, releaseSha: "a".repeat(40), oneShot: true, envelopeId: "envelope", envelopeVersion: 1, envelopeHash: "envelope-hash", submitEvidenceHash: "submit-hash", accountSecretReference: "secret-ref" };
    expect(cleanLoginApprovalHash(input)).not.toBe(cleanLoginApprovalHash({ ...input, maxBudgetUsd: 0.5 }));
    expect(cleanLoginApprovalHash(input)).not.toBe(cleanLoginApprovalHash({ ...input, releaseSha: "b".repeat(40) }));
  });
  it("blocks release mismatch and reuse before a run or browser context exists", async () => {
    const execute = vi.spyOn(PlatformDslRuntime.prototype, "execute");
    const approval: any = { id: "approval", releaseSha: "b".repeat(40), oneShot: true, status: "APPROVED_NOT_STARTED", consumedAt: null, revokedAt: null, expiresAt: new Date("2099-01-01"), allowedStage: "clean_login" };
    const prisma = { productionCleanLoginApproval: { findUnique: vi.fn(async () => approval), updateMany: vi.fn(async () => ({ count: 1 })) } };
    const runs = { createRun: vi.fn() };
    const runner = new ProductionCleanLoginRunner(prisma as never, { enabled: vi.fn(() => true) } as never, runs as never, { get: vi.fn((key: string) => key === "VERIFLOW_BUILD_SHA" ? "a".repeat(40) : "site") } as never);
    await expect(runner.execute({ approvalId: "approval" })).rejects.toThrow("release_mismatch");
    expect(prisma.productionCleanLoginApproval.updateMany).not.toHaveBeenCalled();
    expect(runs.createRun).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    approval.releaseSha = "a".repeat(40); approval.status = "CONSUMED"; approval.consumedAt = new Date();
    await expect(runner.execute({ approvalId: "approval" })).rejects.toThrow("approval_unavailable");
    expect(execute).not.toHaveBeenCalled();
    execute.mockRestore();
  });
  it("rejects approval hash mismatch and an unconfirmed account before any browser action", async () => {
    const future = new Date("2099-08-04T00:00:00Z"); const envelope = { id: "envelope", adapterVersionId: "version", status: "REVIEWED", allowedMethod: "POST", allowedPath: "/login", maxPostCount: 1, allowedBeforeAssertionOnly: true, envelopeVersion: 1, envelopeHash: "envelope-hash", expectedSubmitEvidenceHash: "submit-hash" }; const base = { id: "approval", siteId: "site", siteAccountCredentialId: "credential", adapterId: "adapter", adapterVersionId: "version", approvedByUserId: "user", expiresAt: future, policyReference: "https://site.test/policy", maxBudgetUsd: 1, allowedStage: "clean_login", revokedAt: null, releaseSha, oneShot: true, status: "APPROVED_NOT_STARTED", consumedAt: null, loginMutationEnvelopeId: "envelope", loginMutationEnvelopeVersion: 1, loginMutationEnvelopeHash: "envelope-hash", loginMutationSubmitEvidenceHash: "submit-hash", accountSecretReference: "secret", loginMutationEnvelope: envelope, site: { automationAllowed: true, disabledUntil: null, domain: "site.test" }, siteAccountCredential: { status: "allocated", confirmedAt: null, secretRef: "secret", emailAccount: { status: "available" } }, adapter: { status: "canary", type: "exact" } };
    const prisma = { productionCleanLoginApproval: { findUnique: vi.fn(async () => ({ ...base, approvalHash: "wrong" })) } };
    const runner = new ProductionCleanLoginRunner(prisma as never, {} as never, {} as never, { get: vi.fn(() => releaseSha) } as never);
    await expect(runner.preflight({ approvalId: "approval" })).rejects.toThrow("hash_mismatch");
    prisma.productionCleanLoginApproval.findUnique.mockResolvedValue({ ...base, approvalHash: cleanLoginApprovalHash({ siteId: base.siteId, credentialId: base.siteAccountCredentialId, adapterId: base.adapterId, adapterVersionId: base.adapterVersionId, approvedByUserId: base.approvedByUserId, expiresAt: future, policyReference: base.policyReference, maxBudgetUsd: 1, releaseSha, oneShot: true, envelopeId: envelope.id, envelopeVersion: envelope.envelopeVersion, envelopeHash: envelope.envelopeHash, submitEvidenceHash: envelope.expectedSubmitEvidenceHash, accountSecretReference: "secret" }) });
    await expect(runner.preflight({ approvalId: "approval" })).rejects.toThrow("account_not_confirmed");
  });
  it("reports missing policy approval as a read-only execution blocker", async () => {
    const prisma = {
      site: { findUnique: vi.fn(async () => ({ id: "site", domain: "site.test", automationAllowed: true, requiresCaptcha: false, accountCredentials: [{ id: "credential", status: "confirmed", confirmedAt: new Date(), secretRef: "secret", emailAccount: { status: "available", secretRef: "mail" } }] })) },
      adapterPlatformBinding: { findFirst: vi.fn(async () => ({ adapterId: "adapter", adapterVersionId: "version", adapter: { type: "exact", status: "canary" }, adapterVersion: { id: "version", contract: contract() }, siteContract: null })) },
      productionCleanLoginApproval: { findFirst: vi.fn(async () => null) }
    };
    const runner = new ProductionCleanLoginRunner(prisma as never, {} as never, {} as never, { get: vi.fn(() => releaseSha) } as never);
    const readiness = await runner.readiness("site");
    expect(readiness.executionReady).toBe(false);
    expect(readiness.blockingReasons).toContain("current_operator_clean_login_approval_missing");
    expect(prisma.productionCleanLoginApproval.findFirst).toHaveBeenCalled();
  });
  it("does not open the DSL browser during a readiness dry-run", async () => {
    const execute = vi.spyOn(PlatformDslRuntime.prototype, "execute");
    const prisma = {
      site: { findUnique: vi.fn(async () => ({ id: "site", domain: "site.test", automationAllowed: true, requiresCaptcha: false, accountCredentials: [] })) },
      adapterPlatformBinding: { findFirst: vi.fn(async () => null) }
    };
    const runner = new ProductionCleanLoginRunner(prisma as never, {} as never, {} as never, { get: vi.fn(() => releaseSha) } as never);
    await expect(runner.readiness("site")).resolves.toMatchObject({ executionReady: false, accountConfirmed: false });
    expect(execute).not.toHaveBeenCalled();
    execute.mockRestore();
  });
  it("rejects an approval whose exact adapter version has no binding", async () => {
    const future = new Date("2099-08-04T00:00:00Z"); const envelope = { id: "envelope", adapterVersionId: "version", status: "REVIEWED", allowedMethod: "POST", allowedPath: "/login", maxPostCount: 1, allowedBeforeAssertionOnly: true, envelopeVersion: 1, envelopeHash: "envelope-hash", expectedSubmitEvidenceHash: "submit-hash" }; const base = { id: "approval", siteId: "site", siteAccountCredentialId: "credential", adapterId: "adapter", adapterVersionId: "version", approvedByUserId: "user", expiresAt: future, policyReference: "https://site.test/policy", maxBudgetUsd: 1, allowedStage: "clean_login", revokedAt: null, releaseSha, oneShot: true, status: "APPROVED_NOT_STARTED", consumedAt: null, loginMutationEnvelopeId: "envelope", loginMutationEnvelopeVersion: 1, loginMutationEnvelopeHash: "envelope-hash", loginMutationSubmitEvidenceHash: "submit-hash", accountSecretReference: "secret", loginMutationEnvelope: envelope, site: { automationAllowed: true, disabledUntil: null, domain: "site.test" }, siteAccountCredential: { status: "confirmed", confirmedAt: new Date(), secretRef: "secret", emailAccountId: "email", emailAccount: { status: "available" } }, adapter: { status: "canary", type: "exact" }, adapterVersion: { contract: contract() } };
    const prisma = { productionCleanLoginApproval: { findUnique: vi.fn(async () => ({ ...base, approvalHash: cleanLoginApprovalHash({ siteId: base.siteId, credentialId: base.siteAccountCredentialId, adapterId: base.adapterId, adapterVersionId: base.adapterVersionId, approvedByUserId: base.approvedByUserId, expiresAt: future, policyReference: base.policyReference, maxBudgetUsd: 1, releaseSha, oneShot: true, envelopeId: envelope.id, envelopeVersion: envelope.envelopeVersion, envelopeHash: envelope.envelopeHash, submitEvidenceHash: envelope.expectedSubmitEvidenceHash, accountSecretReference: "secret" }) })) }, adapterPlatformBinding: { findFirst: vi.fn(async () => null) } };
    const runner = new ProductionCleanLoginRunner(prisma as never, {} as never, {} as never, { get: vi.fn(() => releaseSha) } as never);
    await expect(runner.preflight({ approvalId: "approval" })).rejects.toThrow("exact_binding_missing");
  });
});

function contract() {
  return {
    id: "static", domain: "site.test", version: 1, adapterType: "exact", policy: { automationAllowed: true, allowedHosts: ["site.test"], humanGates: [] }, capabilities: ["login"], entrypoints: { login: "https://site.test/login" }, auth: { kind: "password" },
    loginFlow: { loginUrl: "https://site.test/login", emailTarget: { label: "Email" }, passwordTarget: { label: "Password" }, submitTarget: { role: "button", name: "Login" }, successAssertions: [{ kind: "element_visible", value: "dashboard", target: { text: "Dashboard" } }], failureSelectors: [{ cssFallback: ".error" }], captchaStopSelectors: [{ cssFallback: ".captcha" }], allowedHosts: ["site.test"], timeoutMs: 1000 },
    flows: {}, successAssertions: { registration: [], login: [], placement: [], publicPage: [] }, fingerprint: { registrationKind: "email_password", placementKind: "unknown", publicationKind: "unknown", detectedPaths: { login: "/login" }, formSignature: [], authMarkers: [], frameworkHints: [], networkHints: [] }, confidence: 1
  };
}
