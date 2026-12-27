import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { stableSerialize } from "./platform-domain";
import { deriveSiteState, siteEvidencePackageCanonical } from "./platform-site-state-model";
import { PlatformRegistrationCaptchaCapabilityBindingService, REGISTRATION_CAPTCHA_CAPABILITY_POLICY_REVISION } from "./platform-registration-captcha-capability-binding.service";
import { PlatformRegistrationCaptchaSolverReadinessService, REGISTRATION_CAPTCHA_SOLVER_READINESS_POLICY_REVISION } from "./platform-registration-captcha-solver-readiness.service";

const domain = "directory-fixture-a.example", hash = (value: unknown) => createHash("sha256").update(stableSerialize(value)).digest("hex"), authorityHash = "a".repeat(64), planHash = "b".repeat(64);
function source(evidence: Record<string, unknown> = { provider: "image_captcha", challengeImages: [{ host: domain, path: "/captcha.png" }] }) {
  const facts: any[] = [{ kind: "CONTROL", url: `https://${domain}/user/register`, value: { formIndex: 0, controlIndex: 1, targetType: "field", tag: "input", type: "text", name: "captcha", ...evidence }, evidenceHash: "c".repeat(64), provenance: { mode: "browser", sourceId: "challenge-step", observedAt: "2026-08-09T00:00:00.000Z" } }];
  const input: any = { resultId: "result", domain, schemaVersion: "site-evidence-package-v1", terminalStatus: "EVIDENCE_READY", visitedUrls: [`https://${domain}/user/register`], redirects: [], facts, counters: { httpRequests: 0, browserRequests: 1, browserContexts: 1 } }; input.packageHash = hash(siteEvidencePackageCanonical(input)); return deriveSiteState(input);
}
function harness(config: Record<string, string | undefined> = { CAPMONSTER_API_KEY: "configured" }, evidence?: Record<string, unknown>) {
  const snapshot = source(evidence), plan: any = { status: "DECLARATIVE_ONLY", domain, planHash, authorityStateHash: "d".repeat(64), snapshotHash: snapshot.snapshotHash, captchaRequirement: { status: "CAPTCHA_OBSERVED_UNKNOWN_TYPE" }, requiredFields: [{ role: "CAPTCHA", evidenceReferenceIds: [snapshot.evidenceReferences[0]!.id] }], optionalFields: [] };
  const authorityState: any = { domain, authorityHash, stateHash: plan.authorityStateHash, authoritySource: { authorityHash }, siteState: snapshot };
  const binder = new PlatformRegistrationCaptchaCapabilityBindingService({ get: (key: string) => config[key] } as never);
  const flags = { enabled: vi.fn(() => true) };
  const service = new PlatformRegistrationCaptchaSolverReadinessService(flags as never, binder);
  const input: any = { domain, authorityState, registrationPlan: plan, expectedAuthorityHash: authorityHash, expectedRegistrationPlanHash: planHash, expectedCapabilityPolicyRevision: REGISTRATION_CAPTCHA_CAPABILITY_POLICY_REVISION, expectedReadinessPolicyRevision: REGISTRATION_CAPTCHA_SOLVER_READINESS_POLICY_REVISION };
  return { service, input, flags };
}

describe("registration CAPTCHA solver readiness", () => {
  it("binds an IMAGE_CAPTCHA to a bounded same-session image contract without executing anything", () => {
    const fetch = vi.fn(); vi.stubGlobal("fetch", fetch); const { service, input } = harness(), first = service.ready(input), second = service.ready(input);
    expect(first).toMatchObject({ captchaType: "IMAGE_CAPTCHA", challengeEvidence: [{ url: `https://${domain}/user/register`, packageHash: expect.any(String), factHash: expect.any(String) }], provider: { capability: "CAPMONSTER_IMAGE_TO_TEXT", configured: true, credentialMetadataAvailable: true, requestContractSupported: true, pollingContractSupported: true, imageResponseFormatSupported: true }, inputBinding: { requiredInputs: ["imageArtifact"], proxyRequired: false, sameSessionRequired: true, sessionAffinityRequired: true, imageArtifactContract: { mimeTypes: ["image/png", "image/jpeg", "image/gif", "image/webp"], maxBytes: 9_000_000, contentHashRequired: true, challengeControlBindingRequired: true, artifactLifetime: "EPHEMERAL_SAME_SESSION", cookiesPersisted: false, headersPersisted: false } }, executionPolicy: { maxTasks: 2, maxPolls: 24, timeoutMs: 120_000, maxCostPercent: 50, retries: 1 }, readiness: { captchaCapabilityReady: true, solverInputContractReady: true, providerReady: true, executionApprovalReady: false }, executionAllowed: false, blocker: "CAPTCHA_EXECUTION_APPROVAL_REQUIRED" });
    expect(first).toEqual(second); expect(Object.isFrozen(first)).toBe(true); expect(JSON.stringify(first)).not.toContain("CAPMONSTER_API_KEY"); expect(fetch).not.toHaveBeenCalled(); expect(Object.keys(service as any).sort()).toEqual(["captcha", "flags"]); vi.unstubAllGlobals();
  });

  it("fails closed for missing provider configuration, missing image evidence, disabled flag, and bad lineage", () => {
    const missingProvider = harness({}).service.ready(harness({}).input); // separate objects prove no stateful provider operation exists
    expect(missingProvider).toMatchObject({ blocker: "CAPTCHA_PROVIDER_NOT_CONFIGURED", readiness: { providerReady: false } });
    const noImage = harness({ CAPMONSTER_API_KEY: "configured" }, { provider: "recaptcha_v2", siteKey: "key" }).service.ready(harness({ CAPMONSTER_API_KEY: "configured" }, { provider: "recaptcha_v2", siteKey: "key" }).input);
    expect(noImage).toMatchObject({ blocker: "CAPTCHA_IMAGE_ARTIFACT_CONTRACT_MISSING", inputBinding: { sameSessionRequired: false } });
    const disabled = harness(); disabled.flags.enabled.mockReturnValue(false); expect(() => disabled.service.ready(disabled.input)).toThrow("registration_captcha_solver_readiness_disabled");
    const invalid = harness(); invalid.input.expectedAuthorityHash = "x"; expect(() => invalid.service.ready(invalid.input)).toThrow("registration_captcha_solver_readiness_lineage_invalid");
  });

  it("reuses deterministic provider preference and accepts only an immutable lineage-bound approval", () => {
    const preferred = harness({ CAPMONSTER_API_KEY: "configured", CAPGURU_API_KEY: "configured", CAPTCHA_PROVIDER: "capguru" }), initial = preferred.service.ready(preferred.input);
    expect(initial.provider.capability).toBe("CAPGURU_IMAGE_TO_TEXT");
    const approvalCanonical = { schemaVersion: "registration-captcha-execution-approval-v1", domain, authorityHash, registrationPlanHash: planHash, captchaBindingHash: initial.captchaBindingHash, approved: true as const };
    const approved = preferred.service.ready({ ...preferred.input, approval: { ...approvalCanonical, approvalHash: hash(approvalCanonical) } });
    expect(approved.readiness.executionApprovalReady).toBe(true); expect(approved.executionAllowed).toBe(false); expect(approved.blocker).toBeUndefined();
  });
});
