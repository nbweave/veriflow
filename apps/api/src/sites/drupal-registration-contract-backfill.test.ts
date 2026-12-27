import { describe, expect, it } from "vitest";
import {
  buildDrupalRegistrationContract,
  classifyDrupalRegistrationObservation,
  isDrupalCaptchaDeferredRegistrationContract,
  mergeDrupalRegistrationContract,
  prepareDrupalContractBackfillCandidate
} from "./drupal-registration-contract-backfill";
import { buildRegistrationProbeSchemaFromAnalysis } from "./registration-probe";

const NOW = new Date("2026-07-18T12:00:00.000Z");
const registrationUrl = "https://community.example/en/user/register";
const profileUrl = "https://community.example/en/user/42";

function candidate(overrides: Record<string, unknown> = {}) {
  return {
    id: "candidate-001",
    domain: "community.example",
    url: "https://community.example/en/forum/topic/10",
    status: "added",
    updatedAt: NOW,
    analysis: {
      discoveryEngine: "drupal",
      registrationMap: {
        mode: "registration",
        registrationUrl,
        fields: { email: { selector: "input[name='old_mail']" } },
        submit: { selector: "#old-submit" },
        requiredCheckboxes: [{ selector: "#old-terms" }],
        discoveredEntryLinks: []
      }
    },
    ...overrides
  };
}

function observation(overrides: Record<string, unknown> = {}) {
  return {
    observedUrl: registrationUrl,
    observedAt: NOW.toISOString(),
    formCount: 1,
    formMethod: "post",
    formActionUrl: registrationUrl,
    usernameCount: 1,
    emailCount: 1,
    passwordCount: 1,
    passwordConfirmationCount: 1,
    formBuildIdCount: 1,
    formTokenCount: 1,
    formIdCount: 1,
    submitCount: 1,
    unsupportedRequiredClipAount: 0,
    captchaDetected: false,
    botChallengeDetected: false,
    publicProfileExampleUrl: profileUrl,
    publicProfileFinalUrl: profileUrl,
    publicProfileHttpStatus: 200,
    publicProfileMarkerDetected: true,
    ...overrides
  };
}

describe("Drupal GET-only registration contract backfill", () => {
  it("prepares only a classified added Drupal /user/register row", () => {
    expect(prepareDrupalContractBackfillCandidate(candidate())).toMatchObject({ registrationUrl });
    expect(prepareDrupalContractBackfillCandidate(candidate({ status: "testing" }))).toBeNull();
    expect(prepareDrupalContractBackfillCandidate(candidate({ analysis: { registrationMap: { mode: "registration", registrationUrl } } }))).toBeNull();
    expect(prepareDrupalContractBackfillCandidate(candidate({ analysis: { discoveryEngine: "drupal", registrationProbe: {}, registrationMap: { mode: "registration", registrationUrl } } }))).toBeNull();
    expect(prepareDrupalContractBackfillCandidate(candidate({ analysis: { discoveryEngine: "drupal", registrationMap: { mode: "registration", registrationUrl: "https://community.example/en/register" } } }))).toBeNull();
  });

  it("requires a fresh exact Drupal form and a verified anonymous user profile", () => {
    const preparation = prepareDrupalContractBackfillCandidate(candidate())!;
    expect(buildDrupalRegistrationContract(preparation, observation(), NOW)).toMatchObject({
      kind: "drupal_exact_user_register_observed_v1",
      registrationUrl,
      formSelector: "form#user-register-form",
      formActionUrl: registrationUrl,
      publicProfileExampleUrl: profileUrl
    });
  });

  it.each([
    ["missing CSRF token", observation({ formTokenCount: 0 }), "no_exact_form"],
    ["wrong form action", observation({ formActionUrl: "https://community.example/en/user/login" }), "redirect_non_registration"],
    ["unexpected required control", observation({ unsupportedRequiredClipAount: 1 }), "unsupported_required_controls"],
    ["bot wall", observation({ botChallengeDetected: true }), "captcha_or_bot"],
    ["wrong profile prefix", observation({ publicProfileExampleUrl: "https://community.example/user/42" }), "public_profile_missing"],
    ["profile redirect", observation({ publicProfileFinalUrl: "https://community.example/en/user/43" }), "public_profile_not_public"],
    ["private profile response", observation({ publicProfileHttpStatus: 403 }), "public_profile_not_public"],
    ["missing profile marker", observation({ publicProfileMarkerDetected: false }), "public_profile_not_public"],
    ["stale observation", observation({ observedAt: "2026-07-18T11:40:00.000Z" }), "stale_observation"]
  ])("fails closed for %s", (_label, invalid, reason) => {
    const preparation = prepareDrupalContractBackfillCandidate(candidate())!;
    expect(classifyDrupalRegistrationObservation(preparation, invalid as ReturnType<typeof observation>, NOW)).toEqual({ contract: null, reason });
  });

  it("records a CAPTCHA only as a data-only deferred contract", () => {
    const preparation = prepareDrupalContractBackfillCandidate(candidate())!;
    const contract = buildDrupalRegistrationContract(preparation, observation({ captchaDetected: true }), NOW)!;
    expect(contract).toMatchObject({ kind: "drupal_exact_user_register_captcha_required_v1", captcha: "required" });
    expect(isDrupalCaptchaDeferredRegistrationContract(contract)).toBe(true);
  });

  it("does not leave Drupal fields or submit controls for the generic executor", () => {
    const preparation = prepareDrupalContractBackfillCandidate(candidate())!;
    const merged = mergeDrupalRegistrationContract(preparation.analysis, buildDrupalRegistrationContract(preparation, observation(), NOW)!) as any;
    expect(merged.registrationMap).toMatchObject({
      registrationUrl,
      drupalExactRegistration: {
        usernameSelector: "input#edit-name[name='name']",
        emailSelector: "input#edit-mail[name='mail']",
        passwordSelector: "input#edit-pass-pass1[name='pass[pass1]']",
        submitSelector: "#edit-submit"
      }
    });
    expect(merged.registrationMap).not.toHaveProperty("fields");
    expect(merged.registrationMap).not.toHaveProperty("submit");
    expect(merged.registrationMap).not.toHaveProperty("requiredCheckboxes");
    expect(buildRegistrationProbeSchemaFromAnalysis(merged)).toBeNull();
    expect(merged.registrationMap.discoveredEntryLinks).toContainEqual({
      url: profileUrl,
      evidence: "GET-only anonymous Drupal user profile surface verified"
    });
  });
});
