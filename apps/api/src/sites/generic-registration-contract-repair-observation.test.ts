import { describe, expect, it } from "vitest";
import {
  GENERIC_REGISTRATION_CONTRACT_REPAIR_OBSERVATION_ANALYZER,
  GENERIC_REGISTRATION_CONTRACT_REPAIR_OBSERVATION_STAGE,
  buildGenericRegistrationContractRepairObservation
} from "./generic-registration-contract-repair-observation";

const OBSERVED_AT = "2026-07-18T12:00:00.000Z";

function observation(overrides: Record<string, unknown> = {}) {
  return {
    observedUrl: "https://network.example/join",
    observedAt: OBSERVED_AT,
    formCount: 1,
    formId: "join-form",
    formName: null,
    formAction: "https://network.example/join",
    emailSelector: "input#email",
    passwordSelector: "input#password",
    passwordConfirmationSelector: "input#password_confirm",
    usernameSelector: "input#username",
    submitSelector: "#join-submit",
    submitCount: 1,
    unsupportedRequiredClipAount: 0,
    captcha: {
      kind: "turnstile" as const,
      siteKey: "0x4AAAAAAABBBCCCDDDEEEFFF",
      siteKeySelector: "form#join-form .cf-turnstile[data-sitekey]",
      responseSelector: "input[name='cf-turnstile-response']",
      formHash: "1a2b3c4d5e6f7081"
    },
    publicSurfaceExampleUrl: "https://network.example/members/existing-member",
    ...overrides
  };
}

describe("generic registration CAPTCHA repair observation", () => {
  it("creates an append-only redacted snapshot after an exact token CAPTCHA proof", () => {
    const record = buildGenericRegistrationContractRepairObservation({
      siteId: "site-001",
      candidateId: "candidate-001",
      sourceUrl: "https://network.example/?ref=opaque-value",
      observation: observation(),
      exactTokenCaptchaContractProved: true,
      reason: null,
      analysisPersisted: true
    });

    expect(record).toMatchObject({
      siteId: "site-001",
      candidateId: "candidate-001",
      stage: GENERIC_REGISTRATION_CONTRACT_REPAIR_OBSERVATION_STAGE,
      outcome: "exact_token_captcha_contract_proved",
      analyzerVersion: GENERIC_REGISTRATION_CONTRACT_REPAIR_OBSERVATION_ANALYZER,
      sourceUrl: "https://network.example/",
      finalUrl: "https://network.example/join",
      evidenceVersion: "registration-form-shape-v1",
      formCount: 1,
      fieldCount: 4,
      fieldCounts: { email: 1, password: 1, passwordConfirmation: 1, username: 1 },
      facts: {
        repairLane: "explicit_testing_captcha",
        exactTokenCaptchaContractProved: true,
        analysisPersisted: true,
        captchaDetected: true,
        botChallengeDetected: false,
        exactTokenCaptchaDetected: true,
        hasSingleRegistrationForm: true,
        hasSingleSubmit: true,
        hasPublicSurfaceExample: true,
        unsupportedRequiredClipAount: 0
      }
    });
    expect(record.observationHash).toMatch(/^sha256:[a-f0-9]{64}$/);
    const serialized = JSON.stringify(record);
    expect(serialized).not.toContain("input#email");
    expect(serialized).not.toContain("0x4AAAAAAABBBCCCDDDEEEFFF");
    expect(serialized).not.toContain("cf-turnstile-response");
    expect(serialized).not.toContain("opaque-value");
  });

  it("records a direct observer failure without final URL, DOM, or page text", () => {
    const record = buildGenericRegistrationContractRepairObservation({
      candidateId: "candidate-002",
      sourceUrl: "https://network.example/join?csrf=opaque#register",
      observation: null,
      exactTokenCaptchaContractProved: false,
      reason: "invalid",
      analysisPersisted: false
    });

    expect(record).toMatchObject({
      stage: GENERIC_REGISTRATION_CONTRACT_REPAIR_OBSERVATION_STAGE,
      outcome: "exact_token_captcha_contract_not_proved",
      reason: "invalid",
      sourceUrl: "https://network.example/join",
      finalUrl: null,
      formCount: null,
      fieldCount: null,
      facts: expect.objectContaining({
        exactTokenCaptchaContractProved: false,
        analysisPersisted: false,
        captchaDetected: null,
        exactTokenCaptchaDetected: null
      })
    });
  });

  it("does not retain unbounded reason text or callback query values", () => {
    const record = buildGenericRegistrationContractRepairObservation({
      candidateId: "candidate-003",
      sourceUrl: "https://network.example/join?return_to=%2Fprofile",
      observation: observation({
        observedUrl: "https://identity.example/callback?code=one-time-code&state=opaque-state#complete",
        captcha: { kind: "bot_wall" }
      }),
      exactTokenCaptchaContractProved: false,
      reason: "Page said token=secret",
      analysisPersisted: false
    });

    expect(record.reason).toBeNull();
    expect(record.finalUrl).toBe("https://identity.example/callback");
    expect(record.facts).toMatchObject({ captchaDetected: true, botChallengeDetected: true, exactTokenCaptchaDetected: false });
    expect(JSON.stringify(record)).not.toContain("one-time-code");
    expect(JSON.stringify(record)).not.toContain("opaque-state");
    expect(JSON.stringify(record)).not.toContain("return_to");
  });

  it("persists only a bounded count-and-boolean fingerprint for captcha_unknown", () => {
    const record = buildGenericRegistrationContractRepairObservation({
      candidateId: "candidate-004",
      sourceUrl: "https://network.example/join",
      observation: observation({
        captcha: {
          kind: "unknown",
          diagnostic: {
            turnstileWidgetCount: 1,
            recaptchaWidgetCount: 2,
            hcaptchaWidgetCount: 3,
            recaptchaRenderScriptCount: 4,
            recaptchaEnterpriseScriptCount: 5,
            recaptchaResponseFieldCount: 6,
            hcaptchaResponseFieldCount: 7,
            turnstileResponseFieldCount: 8,
            captchaIframeCount: 9,
            captchaImageCount: 10,
            dataSitekeyElementCount: 11,
            hasCaptchaIframe: true,
            hasCaptchaImage: false,
            hasDataSitekey: true,
            singleTokenWidgetInForm: true,
            singleTokenWidgetSiteKeyFormatValid: false,
            singleTokenWidgetResponseFieldCount: 1,
            singleTokenWidgetHasUnexpectedCaptchaEvidenceInForm: true,
            singleTokenWidgetHasStableFormId: false,
            siteKey: "opaque-site-key",
            responseSelector: "textarea[name='g-recaptcha-response']",
            token: "opaque-token",
            pageText: "private page text",
            sourceUrl: "https://secret.example/captcha"
          } as any
        }
      }),
      exactTokenCaptchaContractProved: false,
      reason: "captcha_unknown",
      analysisPersisted: false
    });

    expect(record.facts).toMatchObject({
      captchaDetected: true,
      exactTokenCaptchaDetected: false,
      captchaUnknownDiagnostic: {
        turnstileWidgetCount: 1,
        recaptchaWidgetCount: 2,
        hcaptchaWidgetCount: 3,
        recaptchaRenderScriptCount: 4,
        recaptchaEnterpriseScriptCount: 5,
        recaptchaResponseFieldCount: 6,
        hcaptchaResponseFieldCount: 7,
        turnstileResponseFieldCount: 8,
        captchaIframeCount: 9,
        captchaImageCount: 10,
        dataSitekeyElementCount: 11,
        hasCaptchaIframe: true,
        hasCaptchaImage: false,
        hasDataSitekey: true,
        singleTokenWidgetInForm: true,
        singleTokenWidgetSiteKeyFormatValid: false,
        singleTokenWidgetResponseFieldCount: 1,
        singleTokenWidgetHasUnexpectedCaptchaEvidenceInForm: true,
        singleTokenWidgetHasStableFormId: false
      }
    });
    const serialized = JSON.stringify(record);
    expect(serialized).not.toContain("opaque-site-key");
    expect(serialized).not.toContain("opaque-token");
    expect(serialized).not.toContain("private page text");
    expect(serialized).not.toContain("secret.example");
    expect(serialized).not.toContain("g-recaptcha-response");
  });
});
