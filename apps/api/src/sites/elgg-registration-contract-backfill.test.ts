import { describe, expect, it } from "vitest";
import {
  buildElggRegistrationContract,
  classifyElggRegistrationObservation,
  mergeElggRegistrationContract,
  prepareElggContractBackfillCandidate
} from "./elgg-registration-contract-backfill";
import { hasElggPublicProfileMarker, selectElggPublicProfileUrl } from "./browser-elgg-registration-contract-observer";
import { buildRegistrationProbeSchemaFromAnalysis } from "./registration-probe";

const NOW = new Date("2026-07-18T12:00:00.000Z");
const registrationUrl = "https://community.example/network/register";
const actionUrl = "https://community.example/network/action/register";
const profileUrl = "https://community.example/network/profile/existing-member";

function candidate(overrides: Record<string, unknown> = {}) {
  return {
    id: "candidate-001",
    domain: "community.example",
    url: "https://community.example/network/discussion/42",
    status: "added",
    updatedAt: NOW,
    analysis: {
      discoveryEngine: "elgg",
      registrationMap: {
        mode: "registration",
        registrationUrl,
        fields: {
          email: { selector: "#legacy-email", source: "detected" },
          password: { selector: "#legacy-password", source: "detected" }
        },
        submit: { selector: "#legacy-submit", evidence: ["form action=https://community.example/legacy"] },
        requiredCheckboxes: [{ selector: "#legacy-terms" }],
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
    formActionUrl: actionUrl,
    nameCount: 1,
    emailCount: 1,
    usernameCount: 1,
    passwordCount: 1,
    passwordConfirmationCount: 1,
    requiredExactFieldCount: 5,
    csrfTokenCount: 1,
    csrfTimestampCount: 1,
    freshCsrfTokenCount: 1,
    freshCsrfTimestampCount: 1,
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

describe("Elgg GET-only registration contract backfill", () => {
  it("prepares only an added classified Elgg /register row", () => {
    expect(prepareElggContractBackfillCandidate(candidate())).toMatchObject({ registrationUrl });
    expect(prepareElggContractBackfillCandidate(candidate({ status: "testing" }))).toBeNull();
    expect(prepareElggContractBackfillCandidate(candidate({ analysis: { registrationMap: { mode: "registration", registrationUrl } } }))).toBeNull();
    expect(prepareElggContractBackfillCandidate(candidate({ analysis: { discoveryEngine: "elgg", registrationProbe: {}, registrationMap: { mode: "registration", registrationUrl } } }))).toBeNull();
    expect(prepareElggContractBackfillCandidate(candidate({ analysis: { discoveryEngine: "elgg", registrationMap: { mode: "registration", registrationUrl: "https://community.example/network/signup" } } }))).toBeNull();
  });

  it("requires one fresh standard form, same-origin action, and public profile", () => {
    const preparation = prepareElggContractBackfillCandidate(candidate())!;
    expect(buildElggRegistrationContract(preparation, observation(), NOW)).toMatchObject({
      kind: "elgg_standard_registration_v1",
      registrationUrl,
      registrationActionUrl: actionUrl,
      publicProfileExampleUrl: profileUrl,
      csrfTokenSelector: "input[name='__elgg_token']",
      csrfTimestampSelector: "input[name='__elgg_ts']"
    });
  });

  it.each([
    ["missing fresh CSRF", observation({ freshCsrfTokenCount: 0 }), "no_exact_form"],
    ["same-host wrong action", observation({ formActionUrl: "https://community.example/network/action/login" }), "redirect_non_registration"],
    ["cross-origin action", observation({ formActionUrl: "https://attacker.example/network/action/register" }), "redirect_non_registration"],
    ["custom required field", observation({ unsupportedRequiredClipAount: 1 }), "unsupported_required_controls"],
    ["captcha", observation({ captchaDetected: true }), "captcha_or_bot"],
    ["bot wall", observation({ botChallengeDetected: true }), "captcha_or_bot"],
    ["missing public profile", observation({ publicProfileExampleUrl: null }), "public_profile_missing"],
    ["cross-prefix profile", observation({ publicProfileExampleUrl: "https://community.example/profile/existing-member" }), "public_profile_missing"],
    ["profile redirect", observation({ publicProfileFinalUrl: "https://community.example/network/profile/other-member" }), "public_profile_not_public"],
    ["private profile", observation({ publicProfileHttpStatus: 403 }), "public_profile_not_public"],
    ["soft profile page", observation({ publicProfileMarkerDetected: false }), "public_profile_not_public"],
    ["stale observation", observation({ observedAt: "2026-07-18T11:40:00.000Z" }), "stale_observation"]
  ])("fails closed for %s", (_label, invalid, reason) => {
    const preparation = prepareElggContractBackfillCandidate(candidate())!;
    expect(classifyElggRegistrationObservation(preparation, invalid as ReturnType<typeof observation>, NOW)).toEqual({ contract: null, reason });
  });

  it("stores only selectors already used by the one-shot Elgg executor", () => {
    const preparation = prepareElggContractBackfillCandidate(candidate())!;
    const contract = buildElggRegistrationContract(preparation, observation(), NOW)!;
    const merged = mergeElggRegistrationContract(preparation.analysis, contract) as any;
    expect(merged.registrationMap).toMatchObject({
      registrationUrl,
      fields: {
        email: { selector: "input[name='email']", source: "detected", required: true },
        username: { selector: "input[name='username']", source: "detected", required: true },
        password: { selector: "input[name='password']", source: "detected", required: true },
        passwordConfirmation: { selector: "input[name='password2']", source: "detected", required: true }
      },
      submit: { selector: "input[type='submit']" },
      extendedRegistration: { kind: "elgg_standard_registration_v1", registrationActionUrl: actionUrl }
    });
    expect(merged.registrationMap).not.toHaveProperty("requiredCheckboxes");
    expect(JSON.stringify(merged)).not.toMatch(/__elgg_(?:token|ts)\s*[:=]\s*[^'"\s]+/i);
    expect(buildRegistrationProbeSchemaFromAnalysis(merged)).toMatchObject({ registrationAdapter: "elgg_standard_registration_v1" });
    expect(merged.registrationMap.discoveredEntryLinks).toContainEqual({
      url: profileUrl,
      evidence: "GET-only anonymous Elgg public profile surface verified"
    });
  });

  it("selects and marks only a same-application anonymous profile route", () => {
    expect(selectElggPublicProfileUrl([
      "https://elsewhere.example/network/profile/member",
      "https://community.example/network/profile/existing-member"
    ], "https://community.example/network/discussion/42", registrationUrl)).toBe(profileUrl);
    expect(selectElggPublicProfileUrl([
      "https://community.example/profile/existing-member"
    ], "https://community.example/network/discussion/42", registrationUrl)).toBeNull();
    expect(hasElggPublicProfileMarker("<body class='elgg-page-owner-profile'><div class='elgg-profile'></div></body>")).toBe(true);
    expect(hasElggPublicProfileMarker("<form class='elgg-form-login'></form><div class='elgg-profile'></div>")).toBe(false);
  });
});
