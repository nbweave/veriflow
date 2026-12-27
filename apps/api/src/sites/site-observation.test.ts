import { describe, expect, it } from "vitest";
import { buildSiteObservationAppendData, safeRegistrationObservationEvidence } from "./site-observation";

describe("site observation append data", () => {
  it("creates an immutable-ready snapshot with optional candidate and site links", () => {
    const facts = { forms: 1, fields: ["email"], captcha: false };
    const data = buildSiteObservationAppendData({
      siteId: "site-1",
      candidateId: "candidate-1",
      stage: "registration_contract",
      outcome: "viable",
      reason: "exact_form_detected",
      observedAt: "2026-07-18T10:00:00.000Z",
      analyzerVersion: "wordpress-contract-v1",
      sourceUrl: "https://example.test/register",
      finalUrl: "https://example.test/register/",
      domHash: "sha256:abc",
      screenshotRef: "artifacts/observation.png",
      facts
    });

    facts.fields.push("password");

    expect(data).toMatchObject({
      siteId: "site-1",
      candidateId: "candidate-1",
      stage: "registration_contract",
      outcome: "viable",
      observedAt: new Date("2026-07-18T10:00:00.000Z"),
      sourceUrl: "https://example.test/register",
      finalUrl: "https://example.test/register/",
      facts: { forms: 1, fields: ["email"], captcha: false }
    });
  });

  it("rejects incomplete, non-web, and non-JSON observations before an insert", () => {
    const base = {
      stage: "preflight",
      outcome: "rejected",
      analyzerVersion: "generic-v1",
      sourceUrl: "https://example.test/"
    };

    expect(() => buildSiteObservationAppendData({ ...base, stage: " " })).toThrow("stage");
    expect(() => buildSiteObservationAppendData({ ...base, sourceUrl: "file:///tmp/page.html" })).toThrow("HTTP(S)");
    expect(() => buildSiteObservationAppendData({ ...base, facts: { at: new Date() } })).toThrow("JSON-compatible");
  });

  it("keeps a detached observation when no entity has been promoted yet", () => {
    const data = buildSiteObservationAppendData({
      stage: "discovery",
      outcome: "found",
      analyzerVersion: "serp-v1",
      sourceUrl: "https://example.test/"
    });

    expect(data.siteId).toBeNull();
    expect(data.candidateId).toBeNull();
    expect(data.facts).toEqual({});
  });

  it("reduces browser form data to a deterministic no-secret structural signature", () => {
    const evidence = safeRegistrationObservationEvidence({
      observedUrl: "https://example.test/register?csrf=must-not-be-stored",
      formCount: 1,
      usernameCount: 1,
      emailSelector: "input[name='email']",
      passwordSelector: "input[name='password']",
      passwordConfirmationCount: 1,
      submitCount: 1,
      hcaptchaSiteKey: "site-key-must-not-be-stored",
      csrfToken: "token-must-not-be-stored",
      captcha: "hcaptcha",
      botChallengeDetected: false
    });

    expect(evidence).toMatchObject({
      evidenceVersion: "registration-form-shape-v1",
      formCount: 1,
      fieldCount: 4,
      fieldCounts: { email: 1, password: 1, passwordConfirmation: 1, username: 1 },
      captchaDetected: true,
      botChallengeDetected: false,
      observationHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/)
    });
    expect(JSON.stringify(evidence)).not.toContain("must-not-be-stored");
    expect(JSON.stringify(evidence)).not.toContain("input[name");
  });

  it("validates additive evidence columns before persistence", () => {
    const base = {
      stage: "registration_contract",
      outcome: "observed",
      analyzerVersion: "generic-v1",
      sourceUrl: "https://example.test/"
    };
    expect(() => buildSiteObservationAppendData({ ...base, formCount: -1 })).toThrow("formCount");
    expect(() => buildSiteObservationAppendData({ ...base, fieldCounts: { "not-safe-key": 1 } })).toThrow("fieldCounts keys");
    expect(() => buildSiteObservationAppendData({ ...base, observationHash: "not-a-digest" })).toThrow("sha256");
  });
});
