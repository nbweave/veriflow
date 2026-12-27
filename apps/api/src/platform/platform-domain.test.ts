import { describe, expect, it } from "vitest";
import { fingerprintContentHash, PlatformRunStatus, SiteContractSchema, validateAdapterAction, validateLoginFlowDefinition, validatePlatformTransition, type SiteContract } from "./platform-domain";

const contract: SiteContract = {
  id: "contract-1", domain: "example.com", version: 1, adapterType: "exact", policy: { automationAllowed: true, allowedHosts: ["example.com"], humanGates: [] }, capabilities: ["register", "login", "submit_listing", "verify_public_page"],
  entrypoints: { register: "/register", login: "https://example.com/login" }, auth: { kind: "password" }, flows: { register: { actions: [{ type: "goto", url: "/register" }] } },
  successAssertions: { registration: [], login: [], placement: [], publicPage: [] }, confidence: 0.8,
  fingerprint: { registrationKind: "email_password", placementKind: "user_profile", publicationKind: "instant", detectedPaths: { register: "/register" }, formSignature: [" Email "], authMarkers: [], frameworkHints: [], networkHints: [] }
};

describe("platform contract and state machine", () => {
  it("accepts valid exact, family and generated contracts without code execution", () => {
    expect(SiteContractSchema.safeParse(contract).success).toBe(true);
    expect(SiteContractSchema.safeParse({ ...contract, adapterType: "family", familyId: "nodebb" }).success).toBe(true);
    expect(SiteContractSchema.safeParse({ ...contract, adapterType: "generated" }).success).toBe(true);
  });
  it("rejects arbitrary code, external hosts and invalid confidence", () => {
    expect(validateAdapterAction({ type: "goto", url: "https://evil.example", eval: "x" }, ["example.com"])).not.toEqual([]);
    expect(SiteContractSchema.safeParse({ ...contract, confidence: 2 }).success).toBe(false);
    expect(SiteContractSchema.safeParse({ ...contract, entrypoints: { login: "https://evil.example/login" } }).success).toBe(false);
  });
  it("accepts only an explicit bounded static login surface", () => {
    const flow = { loginUrl: "https://example.com/login", allowedHosts: ["example.com"], emailTarget: { label: "Email" }, passwordTarget: { label: "Password" }, submitTarget: { role: "button", name: "Sign in" }, successAssertions: [{ kind: "url_matches", value: "/dashboard$" }], failureSelectors: [{ cssFallback: ".login-error" }], captchaStopSelectors: [{ cssFallback: ".captcha" }], timeoutMs: 10_000 };
    expect(validateLoginFlowDefinition(flow)).toEqual([]);
    expect(validateLoginFlowDefinition({ ...flow, loginUrl: "https://evil.example/login" })).not.toEqual([]);
    expect(validateLoginFlowDefinition({ ...flow, captchaStopSelectors: [] })).not.toEqual([]);
  });
  it("hashes normalized fingerprints deterministically", () => {
    const first = fingerprintContentHash(contract.fingerprint);
    const second = fingerprintContentHash({ ...contract.fingerprint, formSignature: ["email", " Email "] });
    expect(first).toBe(second);
  });
  it("blocks shortcut and terminal transitions while allowing guarded transitions", () => {
    expect(validatePlatformTransition({ from: PlatformRunStatus.DISCOVERED, to: PlatformRunStatus.LIVE, hasPublicEvidence: true, publicVerificationSucceeded: true })).not.toEqual([]);
    expect(validatePlatformTransition({ from: PlatformRunStatus.REGISTERED, to: PlatformRunStatus.LIVE, hasPublicEvidence: true, publicVerificationSucceeded: true })).not.toEqual([]);
    expect(validatePlatformTransition({ from: PlatformRunStatus.CLEAN_LOGIN_RUNNING, to: PlatformRunStatus.CLEAN_LOGIN_OK, separateCleanLoginRun: true })).toEqual([]);
    expect(validatePlatformTransition({ from: PlatformRunStatus.ADAPTER_READY, to: PlatformRunStatus.REGISTERED })).not.toEqual([]);
    expect(validatePlatformTransition({ from: PlatformRunStatus.ADAPTER_READY, to: PlatformRunStatus.REGISTERED, existingAccountReady: true })).toEqual([]);
    expect(validatePlatformTransition({ from: PlatformRunStatus.REGISTERED, to: PlatformRunStatus.PLACEMENT_RUNNING, contract: { policy: { ...contract.policy, onboardingPlacementException: true } } })).toEqual([]);
    expect(validatePlatformTransition({ from: PlatformRunStatus.LIVE, to: PlatformRunStatus.ANALYZING })).not.toEqual([]);
    expect(validatePlatformTransition({ from: PlatformRunStatus.ANALYZING, to: PlatformRunStatus.HUMAN_REQUIRED })).toEqual([]);
    expect(validatePlatformTransition({ from: PlatformRunStatus.ANALYZING, to: PlatformRunStatus.QUARANTINED })).toContain("transition analyzing -> quarantined is not allowed");
  });
});
