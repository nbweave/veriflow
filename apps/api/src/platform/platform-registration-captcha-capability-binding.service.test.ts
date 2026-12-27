import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { stableSerialize } from "./platform-domain";
import { deriveSiteState, siteEvidencePackageCanonical } from "./platform-site-state-model";
import { PlatformRegistrationCaptchaCapabilityBindingService, REGISTRATION_CAPTCHA_CAPABILITY_POLICY_REVISION } from "./platform-registration-captcha-capability-binding.service";

const domain = "directory-fixture-a.example", planHash = "a".repeat(64), preparationHash = "b".repeat(64), digest = (value: unknown) => createHash("sha256").update(stableSerialize(value)).digest("hex");
function state(value: Record<string, unknown> | null) {
  const facts: any[] = value ? [{ kind: "CONTROL", url: `https://${domain}/register`, value: { formIndex: 0, controlIndex: 0, targetType: "field", tag: "input", type: "text", name: "captcha", ...value }, evidenceHash: "c".repeat(64), provenance: { mode: "http", sourceId: "source-1", observedAt: "2026-08-08T00:00:00.000Z" } }] : [];
  const input: any = { resultId: "result-1", domain, schemaVersion: "site-evidence-package-v1", terminalStatus: "EVIDENCE_READY", visitedUrls: [`https://${domain}/register`], redirects: [], facts, counters: { httpRequests: 0, browserRequests: 0, browserContexts: 0 } }; input.packageHash = digest(siteEvidencePackageCanonical(input)); return deriveSiteState(input);
}
function plan(snapshot: any, observed = true): any { return { status: "DECLARATIVE_ONLY", domain, planHash, snapshotHash: snapshot.snapshotHash, captchaRequirement: { status: observed ? "CAPTCHA_OBSERVED_UNKNOWN_TYPE" : "CAPTCHA_NOT_OBSERVED" }, requiredFields: observed ? [{ role: "CAPTCHA", evidenceReferenceIds: [snapshot.evidenceReferences[0]!.id] }] : [], optionalFields: [] }; }
function preparation(): any { return { domain, registrationPlanHash: planHash, preparationHash, executionEligible: false }; }
function bind(value: Record<string, unknown> | null, config: Record<string, string | undefined> = { CAPMONSTER_API_KEY: "configured", CAPGURU_API_KEY: "configured", CAPTCHA_PROVIDER: "capguru" }, observed = true) { const snapshot = state(value); return new PlatformRegistrationCaptchaCapabilityBindingService({ get: (key: string) => config[key] } as never).bind({ domain, registrationPlan: plan(snapshot, observed), preparation: preparation(), siteState: snapshot, expectedRegistrationPlanHash: planHash, expectedPreparationHash: preparationHash, expectedPolicyRevision: REGISTRATION_CAPTCHA_CAPABILITY_POLICY_REVISION }); }

describe("registration CAPTCHA capability binding", () => {
  it("returns no-CAPTCHA deterministically without selecting a provider", () => {
    const first = bind(null, {}, false), second = bind(null, {}, false); expect(first).toMatchObject({ captchaStatus: "CAPTCHA_NOT_PRESENT", captchaType: "CAPTCHA_NOT_PRESENT", providerConfigured: false, requiredSolverInputs: [], solverExecutionAllowed: false }); expect(first).toEqual(second);
  });
  it.each([
    ["reCAPTCHA v2", { provider: "recaptcha_v2", siteKey: "key" }, "RECAPTCHA_V2"],
    ["reCAPTCHA v3", { provider: "recaptcha_v3", siteKey: "key", action: "register" }, "RECAPTCHA_V3"],
    ["hCaptcha", { provider: "hcaptcha", siteKey: "key" }, "HCAPTCHA"],
    ["Turnstile", { provider: "turnstile", siteKey: "key" }, "TURNSTILE"],
    ["image CAPTCHA", { provider: "image_captcha" }, "IMAGE_CAPTCHA"],
    ["custom CAPTCHA", { provider: "custom_captcha" }, "CUSTOM_CAPTCHA"]
  ])("classifies %s from explicit structural evidence", (_name, evidence, captchaType) => { expect(bind(evidence as Record<string, unknown>)).toMatchObject({ captchaType, evidenceRefs: [expect.any(String)], solverExecutionAllowed: false }); });
  it("fails closed to evidence-insufficient for unknown structural CAPTCHA evidence", () => expect(bind({ label: "captcha" })).toMatchObject({ captchaStatus: "CAPTCHA_TYPE_EVIDENCE_INSUFFICIENT", captchaType: "CAPTCHA_PRESENT_TYPE_UNRESOLVED", providerConfigured: false }));
  it("uses the shared deterministic provider policy and configuration metadata only", () => {
    expect(bind({ provider: "recaptcha_v2", siteKey: "key" })).toMatchObject({ captchaStatus: "CAPTCHA_CAPABILITY_READY", providerCapability: "CAPGURU_RECAPTCHA_V2", providerConfigured: true, requiredSolverInputs: ["pageUrl", "siteKey"] });
    expect(bind({ provider: "turnstile", siteKey: "key" }, { CAPGURU_API_KEY: "configured" })).toMatchObject({ captchaStatus: "CAPTCHA_PROVIDER_UNAVAILABLE", providerConfigured: false });
    expect(bind({ provider: "hcaptcha", siteKey: "key" })).toMatchObject({ captchaStatus: "CAPTCHA_PROVIDER_UNAVAILABLE", providerConfigured: false });
  });
  it("rejects mismatched preparation lineage and exposes no secrets or solver collaborators", () => {
    const snapshot = state({ provider: "recaptcha_v2", siteKey: "key" }); const service = new PlatformRegistrationCaptchaCapabilityBindingService({ get: () => "configured" } as never);
    expect(() => service.bind({ domain, registrationPlan: plan(snapshot), preparation: { ...preparation(), preparationHash: "d".repeat(64) }, siteState: snapshot, expectedRegistrationPlanHash: planHash, expectedPreparationHash: preparationHash, expectedPolicyRevision: REGISTRATION_CAPTCHA_CAPABILITY_POLICY_REVISION })).toThrow("registration_captcha_capability_binding_lineage_invalid");
    const result = bind({ provider: "recaptcha_v2", siteKey: "key" }); expect(JSON.stringify(result)).not.toContain("configured"); expect(Object.isFrozen(result)).toBe(true); expect(Object.keys(service as any)).toEqual(["config"]);
  });
  it("assesses durable evidence without requiring an ephemeral preparation hash", () => {
    const snapshot = state({ provider: "recaptcha_v2", siteKey: "key" }); const service = new PlatformRegistrationCaptchaCapabilityBindingService({ get: () => "configured" } as never);
    expect(service.inspectEvidence({ domain, registrationPlan: plan(snapshot), siteState: snapshot, expectedRegistrationPlanHash: planHash, expectedPolicyRevision: REGISTRATION_CAPTCHA_CAPABILITY_POLICY_REVISION })).toMatchObject({ captchaStatus: "CAPTCHA_CAPABILITY_READY", captchaType: "RECAPTCHA_V2", requiredSolverInputs: ["pageUrl", "siteKey"], solverExecutionAllowed: false });
  });
});
