import { describe, expect, it } from "vitest";
import {
  advanceWordpressBuddyPressContractBackfillState,
  buildWordpressBuddyPressRegistrationContract,
  classifyWordpressBuddyPressRegistrationObservation,
  mergeWordpressBuddyPressRegistrationContract,
  planWordpressBuddyPressContractBackfill,
  prepareWordpressBuddyPressContractBackfillCandidate
} from "./wordpress-buddypress-registration-contract-backfill";

const NOW = new Date("2026-07-18T10:00:00.000Z");
const wordpressRegistrationUrl = "https://blog.example/wp-login.php?action=register";
const wordpressProfileUrl = "https://blog.example/author/existing-member/";
const buddyPressRegistrationUrl = "https://community.example/network/register/";
const buddyPressProfileUrl = "https://community.example/network/members/existing-member/";

function candidate(family: "wordpress" | "buddypress", overrides: Record<string, unknown> = {}) {
  const isBuddyPress = family === "buddypress";
  return {
    id: `candidate-${family}`,
    domain: isBuddyPress ? "community.example" : "blog.example",
    url: isBuddyPress ? buddyPressProfileUrl : wordpressProfileUrl,
    status: "added",
    updatedAt: NOW,
    analysis: {
      pageTitle: isBuddyPress ? "WordPress BuddyPress community" : "WordPress blog",
      registrationMap: {
        registrationUrl: isBuddyPress ? buddyPressRegistrationUrl : wordpressRegistrationUrl,
        discoveredEntryLinks: [{ url: isBuddyPress ? buddyPressProfileUrl : wordpressProfileUrl, evidence: "public example" }],
        fields: {}
      }
    },
    ...overrides
  };
}

function observation(family: "wordpress" | "buddypress", overrides: Record<string, unknown> = {}) {
  const isBuddyPress = family === "buddypress";
  const registrationUrl = isBuddyPress ? buddyPressRegistrationUrl : wordpressRegistrationUrl;
  const profileUrl = isBuddyPress ? buddyPressProfileUrl : wordpressProfileUrl;
  return {
    family,
    observedUrl: registrationUrl,
    observedAt: NOW.toISOString(),
    formCount: 1,
    formActionUrl: registrationUrl,
    usernameCount: 1,
    emailCount: 1,
    passwordCount: isBuddyPress ? 1 : 0,
    passwordConfirmationCount: isBuddyPress ? 1 : 0,
    submitCount: 1,
    unsupportedRequiredClipAount: 0,
    captcha: "none" as const,
    hcaptchaWidgetCount: 0,
    hcaptchaResponseCount: 0,
    hcaptchaSiteKey: null,
    publicProfileExampleUrl: profileUrl,
    publicProfileFinalUrl: profileUrl,
    publicProfileHttpStatus: 200,
    publicProfileMarkerDetected: true,
    ...overrides
  };
}

describe("WordPress/BuddyPress GET-only contract backfill", () => {
  it("prepares current same-origin standard WordPress and BuddyPress routes only", () => {
    expect(prepareWordpressBuddyPressContractBackfillCandidate(candidate("wordpress"))).toMatchObject({ registrationUrl: wordpressRegistrationUrl, publicProfileExampleUrl: wordpressProfileUrl });
    expect(prepareWordpressBuddyPressContractBackfillCandidate(candidate("buddypress"))).toMatchObject({ registrationUrl: buddyPressRegistrationUrl, publicProfileExampleUrl: buddyPressProfileUrl });
    expect(prepareWordpressBuddyPressContractBackfillCandidate(candidate("wordpress", { status: "testing" }))).toBeNull();
    expect(prepareWordpressBuddyPressContractBackfillCandidate(candidate("wordpress", { status: "testing" }), { allowTestingStatus: true })).toMatchObject({ registrationUrl: wordpressRegistrationUrl });
    expect(prepareWordpressBuddyPressContractBackfillCandidate(candidate("wordpress", { analysis: { pageTitle: "WordPress", registrationProbe: {}, registrationMap: {} } }))).toBeNull();
  });

  it("derives only stock WordPress registration from a WordPress profile candidate", () => {
    const prepared = prepareWordpressBuddyPressContractBackfillCandidate(candidate("wordpress", {
      analysis: { pageTitle: "WordPress", registrationMap: { discoveredEntryLinks: [{ url: wordpressProfileUrl }] } }
    }));
    expect(prepared).toMatchObject({ registrationUrl: wordpressRegistrationUrl });
  });

  it("creates existing exact family contracts from fresh anonymous GET facts", () => {
    const wordpress = prepareWordpressBuddyPressContractBackfillCandidate(candidate("wordpress"))!;
    const buddyPress = prepareWordpressBuddyPressContractBackfillCandidate(candidate("buddypress"))!;
    expect(buildWordpressBuddyPressRegistrationContract(wordpress, observation("wordpress"), NOW)).toMatchObject({
      family: "wordpress", extendedRegistration: { kind: "wordpress_standard_password_reset_v1" }
    });
    expect(buildWordpressBuddyPressRegistrationContract(buddyPress, observation("buddypress"), NOW)).toMatchObject({
      family: "buddypress", extendedRegistration: { kind: "wordpress_buddypress_standard_v1" }
    });
  });

  it("accepts supported hCaptcha only when its exact shape and key are observed", () => {
    const preparation = prepareWordpressBuddyPressContractBackfillCandidate(candidate("wordpress"))!;
    const contract = buildWordpressBuddyPressRegistrationContract(preparation, observation("wordpress", {
      captcha: "hcaptcha", hcaptchaWidgetCount: 1, hcaptchaResponseCount: 1, hcaptchaSiteKey: "10000000-ffff-ffff-ffff-000000000001"
    }), NOW);
    expect(contract?.hcaptcha).toMatchObject({ kind: "hcaptcha", formSelector: "form#registerform[name='registerform']" });
    expect(buildWordpressBuddyPressRegistrationContract(preparation, observation("wordpress", { captcha: "hcaptcha", hcaptchaWidgetCount: 2, hcaptchaResponseCount: 1, hcaptchaSiteKey: "valid-key" }), NOW)).toBeNull();
  });

  it.each([
    ["unsupported captcha", observation("wordpress", { captcha: "unsupported" })],
    ["extra required control", observation("wordpress", { unsupportedRequiredClipAount: 1 })],
    ["login redirect", observation("wordpress", { observedUrl: "https://blog.example/wp-login.php" })],
    ["missing profile", observation("wordpress", { publicProfileFinalUrl: null })],
    ["not public profile", observation("wordpress", { publicProfileMarkerDetected: false })],
    ["stale observation", observation("wordpress", { observedAt: "2026-07-18T09:50:00.000Z" })]
  ])("fails closed for %s", (_reason, invalid) => {
    const preparation = prepareWordpressBuddyPressContractBackfillCandidate(candidate("wordpress"))!;
    expect(buildWordpressBuddyPressRegistrationContract(preparation, invalid as ReturnType<typeof observation>, NOW)).toBeNull();
  });

  it("classifies only aggregate-safe skip reasons and resumes after typed candidates", () => {
    const wordpress = candidate("wordpress", { id: "candidate-010" });
    const buddyPress = candidate("buddypress", { id: "candidate-020" });
    const unrelated = candidate("wordpress", { id: "candidate-001", analysis: { pageTitle: "other", registrationMap: {} } });
    const first = planWordpressBuddyPressContractBackfill([buddyPress, unrelated, wordpress], { maxCandidates: 1 });
    expect(first).toMatchObject({ eligible: 2, remainingEligible: 2, nextCursor: "candidate-010", completeAfterPlan: false });
    const resumed = planWordpressBuddyPressContractBackfill([buddyPress, unrelated, wordpress], { cursor: first.nextCursor ?? undefined, maxCandidates: 10 });
    expect(resumed).toMatchObject({ eligible: 2, remainingEligible: 1, nextCursor: "candidate-020", completeAfterPlan: true });

    const preparation = prepareWordpressBuddyPressContractBackfillCandidate(candidate("wordpress"))!;
    expect(classifyWordpressBuddyPressRegistrationObservation(preparation, observation("wordpress", { captcha: "unsupported" }), NOW)).toMatchObject({ reason: "captcha_or_bot" });
  });

  it("merges selectors and public profile evidence but no account or permission", () => {
    const preparation = prepareWordpressBuddyPressContractBackfillCandidate(candidate("wordpress"))!;
    const contract = buildWordpressBuddyPressRegistrationContract(preparation, observation("wordpress"), NOW)!;
    const merged = mergeWordpressBuddyPressRegistrationContract(preparation.analysis, contract) as any;
    expect(merged.registrationMap).toMatchObject({
      registrationUrl: wordpressRegistrationUrl,
      fields: { username: { source: "detected" }, email: { source: "detected" } },
      extendedRegistration: { kind: "wordpress_standard_password_reset_v1" }
    });
    expect(merged.registrationMap.discoveredEntryLinks).toContainEqual(expect.objectContaining({ url: wordpressProfileUrl }));
    expect(JSON.stringify(merged)).not.toMatch(/permission|credential|account.*created/i);
  });

  it("keeps resumable state free of URLs and candidate identifiers", () => {
    const state = advanceWordpressBuddyPressContractBackfillState({
      previous: null, cursor: "candidate-010", processed: 2, observed: 1, persisted: 0,
      skipped: { no_exact_form: 1, public_profile_not_public: 1 }, errors: 0, completed: false, updatedAt: NOW.toISOString()
    });
    expect(state).toMatchObject({ processedCandidates: 2, observedCandidates: 1, skipped: { no_exact_form: 1, public_profile_not_public: 1 } });
    expect(JSON.stringify(state)).not.toMatch(/example|https?:\/\//i);
  });
});
