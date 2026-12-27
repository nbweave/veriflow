import { describe, expect, it } from "vitest";
import {
  buildDeterministicLearningAdmission,
  candidateRequiresCaptcha,
  getDeterministicLearningAdmissionReasons
} from "./deterministic-learning-admission";

describe("deterministic learning admission", () => {
  it("defers CAPTCHA candidates without relying on a provider", () => {
    const candidate = {
      domain: "captcha.example",
      status: "added",
      analysis: { capabilities: { captchaDetected: true }, registrationMap: { blockers: [{ type: "captcha" }] } }
    };
    const admission = buildDeterministicLearningAdmission([candidate]);

    expect(candidateRequiresCaptcha(candidate)).toBe(true);
    expect(getDeterministicLearningAdmissionReasons(candidate, admission)).toContain("deterministic_policy:captcha_deferred");
  });

  it("blocks a fresh duplicate while an earlier candidate for the domain has a terminal attempt", () => {
    const failed = {
      siteId: "site-1",
      domain: "same.example",
      status: "manual_review",
      testStatus: "manual_review",
      manualReviewTests: 1,
      reason: "Could not discover profile placement fields after registration"
    };
    const fresh = { siteId: "site-1", domain: "same.example", status: "added", testStatus: "not_started" };
    const admission = buildDeterministicLearningAdmission([failed, fresh]);

    expect(getDeterministicLearningAdmissionReasons(fresh, admission)).toContain("deterministic_policy:failed_domain_sibling");
  });

  it("keeps an untouched non-CAPTCHA candidate eligible", () => {
    const candidate = {
      siteId: "site-1",
      domain: "ready.example",
      status: "added",
      testStatus: "not_started",
      analysis: { capabilities: {}, registrationMap: { mode: "registration", blockers: [] } },
      site: { requiresCaptcha: false },
      scenario: { schema: { kind: "playwright_steps", steps: [{ action: "goto", url: "{{siteUrl}}" }] } }
    };
    const admission = buildDeterministicLearningAdmission([candidate]);

    expect(getDeterministicLearningAdmissionReasons(candidate, admission)).toEqual([]);
  });

  it("does not treat a structured legacy reason as a terminal text failure", () => {
    const candidate = {
      domain: "legacy.example",
      status: "manual_review",
      reason: { code: "legacy_error" }
    };
    const admission = buildDeterministicLearningAdmission([candidate]);

    expect(getDeterministicLearningAdmissionReasons(candidate, admission)).toEqual([]);
  });
});
