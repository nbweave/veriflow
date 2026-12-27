import { describe, expect, it } from "vitest";
import { buildCandidateExecutionEvidenceObservation, buildRegistrationSurfaceLineage, CANDIDATE_EXECUTION_EVIDENCE_MAX_AGE_MS, resolveCandidateExecutionEvidence } from "./platform-candidate-execution-evidence";

const observedAt = new Date("2026-08-14T00:00:00.000Z");

describe("canonical candidate execution evidence", () => {
  it("round-trips one immutable permission-bound READY package", () => {
    const row = persisted();
    const result = resolveCandidateExecutionEvidence(row, { domain: "example.test", permissionEvidenceId: "permission-1" }, new Date(observedAt.getTime() + 60_000));

    expect(result).toMatchObject({ status: "FRESH", observationId: "observation-1", evidence: { registrationEntrypoint: "https://example.test/register", loginEntrypoint: "https://example.test/login", publicProfileUrl: "https://example.test/user/member", semanticFields: ["EMAIL", "PASSWORD", "PASSWORD_CONFIRMATION", "USERNAME"], registrationSurface: { flowClass: "SINGLE_STAGE_ACCOUNT_FORM", methodClass: "POST", actionClass: "REGISTRATION" }, requiredRoutes: expect.arrayContaining([expect.objectContaining({ purpose: "REGISTRATION", path: "/register", robotsDecision: "ALLOWED" }), expect.objectContaining({ purpose: "SETTINGS_EDIT", path: "/settings/profile", robotsDecision: "ALLOWED" })]), capabilityFamily: "PUBLIC_COMMUNITY_PROFILE" } });
    expect(Object.isFrozen(result)).toBe(true);
    expect(JSON.stringify(row)).not.toMatch(/selector|rawHtml|cookie|token|passwordValue/iu);
  });

  it("fails closed for stale, tampered, cross-domain, or permission-mismatched packages", () => {
    const row = persisted();
    expect(resolveCandidateExecutionEvidence(row, { domain: "example.test", permissionEvidenceId: "permission-1" }, new Date(observedAt.getTime() + CANDIDATE_EXECUTION_EVIDENCE_MAX_AGE_MS + 1)).status).toBe("STALE");
    expect(resolveCandidateExecutionEvidence({ ...row, facts: { ...(row.facts as object), capabilityFamily: "TAMPERED" } }, { domain: "example.test", permissionEvidenceId: "permission-1" }, observedAt).status).toBe("INVALID");
    expect(resolveCandidateExecutionEvidence(row, { domain: "other.test", permissionEvidenceId: "permission-1" }, observedAt).status).toBe("INVALID");
    expect(resolveCandidateExecutionEvidence(row, { domain: "example.test", permissionEvidenceId: "permission-2" }, observedAt).status).toBe("INVALID");
  });

  it("refuses incomplete auth, human-gated, and non-admitted policy inputs", () => {
    expect(() => build({ registrationSurface: surface(["EMAIL"]) })).toThrow("registration_incomplete");
    expect(() => build({ challenge: { captcha: true, mfa: false, phone: false, payment: false, inviteOnly: false } as never })).toThrow("human_gate_present");
    expect(() => build({ policy: { automationAllowed: true, robotsDecision: "ALLOWED", explicitAutomationProhibition: true } as never })).toThrow("policy_not_admitted");
  });

  it.each(["EMAIL_FIRST", "USERNAME_PASSWORD_FIRST", "MAGIC_LINK_EMAIL", "MULTI_STEP_GENERIC", "UNSUPPORTED"])("does not promote unsupported runtime flow class %s to READY", (flowClass) => {
    expect(() => buildRegistrationSurfaceLineage({ domain: "example.test", entrypoint: "https://example.test/register", flowClass: flowClass as never, methodClass: "POST", actionClass: "REGISTRATION", actionUrl: "https://example.test/register", semanticFields: ["EMAIL", "PASSWORD"], ownedSubmitPresent: true, contextConfidence: "HIGH", observationMethod: "COMPOSITE_READONLY" })).toThrow("registration_flow_unsupported");
  });

  it("requires route-scoped evidence for every execution-critical purpose", () => {
    expect(() => build({ requiredRoutes: routes().filter((route) => route.purpose !== "SETTINGS_EDIT") })).toThrow("required_routes_invalid");
  });
});

function persisted() {
  return { id: "observation-1", ...build() };
}

function build(overrides: Record<string, unknown> = {}) {
  return buildCandidateExecutionEvidenceObservation({
    domain: "example.test",
    observedAt,
    permission: { id: "permission-1", evidenceType: "public-registration-reviewed", evidenceReference: "https://registry.example/source", registrySource: "registry:nodebb", registryDigest: "a".repeat(64) },
    registrationSurface: surface(),
    requiredRoutes: routes(),
    loginEntrypoint: "https://example.test/login",
    publicProfileUrl: "https://example.test/user/member",
    publicWebsiteFieldObserved: true,
    publicIdentityObserved: true,
    capabilityFamily: "PUBLIC_COMMUNITY_PROFILE",
    observationMethod: "COMPOSITE_READONLY",
    policy: { automationAllowed: true, robotsDecision: "ALLOWED", explicitAutomationProhibition: false },
    challenge: { captcha: false, mfa: false, phone: false, payment: false, inviteOnly: false },
    ...overrides
  } as never);
}

function surface(semanticFields = ["EMAIL", "USERNAME", "PASSWORD", "PASSWORD_CONFIRMATION"]) { return buildRegistrationSurfaceLineage({ domain: "example.test", entrypoint: "https://example.test/register", flowClass: "SINGLE_STAGE_ACCOUNT_FORM", methodClass: "POST", actionClass: "REGISTRATION", actionUrl: "https://example.test/register", semanticFields, ownedSubmitPresent: true, contextConfidence: "HIGH", observationMethod: "COMPOSITE_READONLY" }); }
function routes() { return [
  { purpose: "REGISTRATION", url: "https://example.test/register" }, { purpose: "LOGIN", url: "https://example.test/login" },
  { purpose: "PUBLIC_PROFILE", url: "https://example.test/user/member" }, { purpose: "SETTINGS_EDIT", url: "https://example.test/settings/profile" }
].map((route) => ({ ...route, observedAt, robotsDecision: "ALLOWED", observationMethod: "COMPOSITE_READONLY" })); }
