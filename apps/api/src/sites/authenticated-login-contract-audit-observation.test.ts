import { describe, expect, it } from "vitest";
import {
  AUTHENTICATED_LOGIN_CONTRACT_AUDIT_ANALYZER,
  AUTHENTICATED_LOGIN_CONTRACT_AUDIT_STAGE,
  buildAuthenticatedLoginContractAuditObservation
} from "./authenticated-login-contract-audit-observation";

const OBSERVED_AT = "2026-07-18T12:00:00.000Z";

function observation(overrides: Record<string, unknown> = {}) {
  return {
    observedUrl: "https://community.example/login",
    observedAt: OBSERVED_AT,
    formCount: 1,
    formId: "local-login",
    formAction: "https://community.example/login",
    formActionSameOrigin: true,
    identifierSelector: "input#identifier",
    identifierKind: "username_or_email" as const,
    passwordSelector: "input#password",
    submitSelector: "#login-submit",
    submitCount: 1,
    unsupportedRequiredClipAount: 0,
    captchaDetected: false,
    botChallengeDetected: false,
    ssoDetected: false,
    externalFormActionDetected: false,
    ...overrides
  };
}

describe("authenticated login contract audit observation", () => {
  it("appends a redacted exact-contract outcome without DOM or credential material", () => {
    const record = buildAuthenticatedLoginContractAuditObservation({
      siteId: "site-001",
      candidateId: "candidate-001",
      sourceUrl: "https://community.example/",
      observation: observation(),
      exactContractProved: true,
      reason: null,
      analysisPersisted: true
    });

    expect(record).toMatchObject({
      siteId: "site-001",
      candidateId: "candidate-001",
      stage: AUTHENTICATED_LOGIN_CONTRACT_AUDIT_STAGE,
      outcome: "exact_contract_proved",
      analyzerVersion: AUTHENTICATED_LOGIN_CONTRACT_AUDIT_ANALYZER,
      sourceUrl: "https://community.example/",
      finalUrl: "https://community.example/login",
      evidenceVersion: "registration-form-shape-v1",
      formCount: 1,
      fieldCount: 2,
      fieldCounts: { username: 1, password: 1 },
      facts: {
        exactContractProved: true,
        analysisPersisted: true,
        formActionSameOrigin: true,
        hasSingleSubmit: true,
        ssoDetected: false
      }
    });
    expect(record.observationHash).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(JSON.stringify(record)).not.toContain("input#identifier");
    expect(JSON.stringify(record)).not.toContain("input#password");
  });

  it("records an unproved target even when the observer returned no document", () => {
    const record = buildAuthenticatedLoginContractAuditObservation({
      candidateId: "candidate-002",
      sourceUrl: "https://community.example/",
      observation: null,
      exactContractProved: false,
      reason: "captcha_or_bot",
      analysisPersisted: false
    });

    expect(record).toMatchObject({
      stage: AUTHENTICATED_LOGIN_CONTRACT_AUDIT_STAGE,
      outcome: "exact_contract_not_proved",
      reason: "captcha_or_bot",
      finalUrl: null,
      formCount: null,
      fieldCount: null,
      facts: expect.objectContaining({
        exactContractProved: false,
        analysisPersisted: false,
        captchaDetected: null,
        formActionSameOrigin: null
      })
    });
  });

  it("allows only bounded classifier reasons", () => {
    const record = buildAuthenticatedLoginContractAuditObservation({
      candidateId: "candidate-003",
      sourceUrl: "https://community.example/",
      observation: observation({ identifierKind: "email" }),
      exactContractProved: false,
      reason: "Page said password=secret",
      analysisPersisted: false
    });

    expect(record.reason).toBeNull();
    expect(record.fieldCounts).toEqual({ email: 1, password: 1 });
  });

  it("stores only scheme, origin, and path for OAuth redirect URLs", () => {
    const record = buildAuthenticatedLoginContractAuditObservation({
      candidateId: "candidate-004",
      sourceUrl: "https://community.example/login?return_to=%2Fdashboard#sign-in",
      observation: observation({
        observedUrl: "https://identity.example:8443/oauth/callback?code=one-time-code&state=opaque-state#complete"
      }),
      exactContractProved: false,
      reason: "sso_detected",
      analysisPersisted: false
    });

    expect(record.sourceUrl).toBe("https://community.example/login");
    expect(record.finalUrl).toBe("https://identity.example:8443/oauth/callback");
    expect(JSON.stringify(record)).not.toContain("opaque-state");
    expect(JSON.stringify(record)).not.toContain("one-time-code");
    expect(JSON.stringify(record)).not.toContain("return_to");
  });
});
