import { describe, expect, it } from "vitest";
import { classifyLearningPreflight, isPrivateAddress, readFreshLearningPreflight, resolvePublicCandidateUrl } from "./learning-candidate-preflight";
import type { SiteIntakeAnalysis } from "./site-intake-analysis";

function analysis(overrides: Partial<SiteIntakeAnalysis> = {}): SiteIntakeAnalysis {
  return {
    version: 1,
    analyzer: "test",
    confidence: "high",
    source: "html_fetch",
    fetchedUrl: "https://example.com/register",
    httpStatus: 200,
    registrationMap: {
      version: 1,
      mode: "registration",
      entryUrl: "https://example.com",
      registrationUrl: "https://example.com/register",
      source: "html_fetch",
      confidence: "high",
      discoveredEntryLinks: [], fields: {
        email: { selector: "#email", kind: "email", required: true, source: "detected" },
        password: { selector: "#password", kind: "password", required: true, source: "detected" },
        description: { selector: "#bio", kind: "description", required: false, source: "detected" },
        link: { selector: "#website", kind: "link", required: false, source: "detected" }
      }, postRegistration: {
        emailConfirmation: { status: "not_detected", instruction: "" },
        profile: { status: "needs_discovery_after_registration", instruction: "" },
        placement: { descriptionSelector: "", linkSelector: "", publishSelector: "", successCheck: "" }
      }, blockers: [], instructions: [], verification: { requiredPassedTests: 1, smokeRequired: true, promotionGate: "" }
    },
    stages: [],
    capabilities: {
      registrationFormDetected: true, emailConfirmationLikely: false, profileUrlDetected: false,
      descriptionFieldDetected: true, linkFieldDetected: true, captchaDetected: false,
      botChallengeDetected: false, indexingBlockedDetected: false, publicPostingUnavailableDetected: false,
      authWallDetected: false, unsupportedRequiredFieldDetected: false
    },
    manualReviewRequired: false,
    reason: "Registration form detected",
    ...overrides
  };
}

describe("learning candidate preflight", () => {
  it("accepts a reachable registration path", () => {
    expect(classifyLearningPreflight(analysis())).toMatchObject({ status: "viable", score: 95 });
  });

  it("moves bot challenges to cooldown", () => {
    const value = analysis({ capabilities: { ...analysis().capabilities, botChallengeDetected: true } });
    expect(classifyLearningPreflight(value)).toMatchObject({ status: "cooldown" });
  });

  it("defers CAPTCHA pages from deterministic learning", () => {
    const value = analysis({ capabilities: { ...analysis().capabilities, captchaDetected: true } });
    expect(classifyLearningPreflight(value)).toMatchObject({
      status: "terminal_blocked",
      reason: "CAPTCHA deferred by deterministic non-CAPTCHA policy",
      signals: ["captcha"]
    });
  });

  it("blocks login-only pages", () => {
    const value = analysis({ capabilities: { ...analysis().capabilities, registrationFormDetected: false, authWallDetected: true } });
    expect(classifyLearningPreflight(value)).toMatchObject({ status: "auth_wall" });
  });

  it("does not send a stale or generic page to the individual-scenario backlog", () => {
    const current = analysis();
    const value = analysis({
      fetchedUrl: "about:blank",
      registrationMap: current.registrationMap,
      capabilities: { ...current.capabilities, registrationFormDetected: false, descriptionFieldDetected: false, linkFieldDetected: false }
    });
    expect(classifyLearningPreflight(value)).toMatchObject({
      status: "terminal_blocked",
      reason: "No current registration or direct-submission form"
    });
  });

  it("requires an individual scenario when registration or placement selectors are fallback-only", () => {
    const current = analysis();
    const value = analysis({
      registrationMap: {
        ...current.registrationMap,
        fields: {
          ...current.registrationMap.fields,
          password: { selector: "input[type=password]", kind: "password", required: true, source: "fallback" },
          link: { selector: "input[type=url]", kind: "link", required: false, source: "fallback" }
        }
      }
    });
    expect(classifyLearningPreflight(value)).toMatchObject({
      status: "individual_scenario_required",
      reason: "Individual scenario required: detected selectors are missing for password, link"
    });
  });

  it("blocks newsletter subscriptions before the individual-scenario queue", () => {
    const current = analysis();
    const value = analysis({
      registrationMap: {
        ...current.registrationMap,
        fields: {
          ...current.registrationMap.fields,
          password: { selector: "input[type=password]", kind: "password", required: true, source: "fallback" },
          link: { selector: "input[type=url]", kind: "link", required: false, source: "fallback" }
        },
        submit: { selector: "input[name='subscribe']", evidence: ["Subscribe to our newsletter"] }
      }
    });

    expect(classifyLearningPreflight(value)).toMatchObject({
      status: "terminal_blocked",
      score: 0,
      reason: "Newsletter subscription is not account registration",
      signals: ["newsletter_subscription"]
    });
  });

  it("does not block real registration merely because newsletter opt-in copy is present", () => {
    const current = analysis();
    const value = analysis({
      registrationMap: {
        ...current.registrationMap,
        submit: {
          selector: "button[type='submit']",
          evidence: ["Create an account", "Optional newsletter updates"]
        }
      }
    });

    expect(classifyLearningPreflight(value)).toMatchObject({ status: "viable", score: 95 });
  });

  it("keeps passwordless username registration when newsletter opt-in copy is incidental", () => {
    const current = analysis();
    const value = analysis({
      registrationMap: {
        ...current.registrationMap,
        fields: {
          ...current.registrationMap.fields,
          username: { selector: "#username", kind: "username", required: true, source: "detected" },
          password: { selector: "input[type=password]", kind: "password", required: true, source: "fallback" }
        },
        submit: {
          selector: "input[name='wp-submit']",
          evidence: ["form id=registerform", "A password link will be sent", "Optional newsletter updates"]
        }
      }
    });

    expect(classifyLearningPreflight(value)).toMatchObject({ status: "individual_scenario_required" });
  });

  it("does not treat a password registration route named subscribe as a newsletter", () => {
    const current = analysis();
    const value = analysis({
      registrationMap: {
        ...current.registrationMap,
        submit: {
          selector: "button[type='submit']",
          evidence: ["form action=/subscribe", "Email Password Date of birth Register"]
        }
      }
    });

    expect(classifyLearningPreflight(value)).toMatchObject({ status: "viable", score: 95 });
  });

  it("keeps an exact extended WoWonder form eligible despite required file and date fields", () => {
    const current = analysis();
    const value = analysis({
      capabilities: { ...current.capabilities, unsupportedRequiredFieldDetected: true, linkFieldDetected: false },
      registrationMap: {
        ...current.registrationMap,
        fields: { ...current.registrationMap.fields, link: undefined },
        extendedRegistration: {
          kind: "wowonder_extended_v1",
          formSelector: "form#register",
          usernameSelector: "#username",
          emailSelector: "#email",
          firstNameSelector: "#first_name",
          lastNameSelector: "#last_name",
          passwordSelector: "#password",
          passwordConfirmationSelector: "#confirm_password",
          birthdaySelector: "#birthday",
          relationshipSelector: "#relationship",
          aboutSelector: "#about",
          schoolSelector: "#school",
          workingSelector: "#working",
          genderSelector: "#gender",
          avatarSelector: "#register_avatar",
          coverSelector: "#register_cover",
          termsSelector: "#accept_terms",
          locationButtonSelector: "#vev-register-location-btn",
          locationStatusSelector: "#vev-register-location-status",
          latitudeSelector: "#register_lat",
          longitudeSelector: "#register_lng",
          accuracySelector: "#register_accuracy",
          locationSourceSelector: "#register_location_source",
          submitSelector: "#sign_submit"
        }
      }
    });

    expect(classifyLearningPreflight(value)).toMatchObject({
      status: "individual_scenario_required",
      reason: "Individual scenario required: detected selectors are missing for link"
    });
  });

  it("rejects stale cached probes", () => {
    const probe = classifyLearningPreflight(analysis(), new Date("2026-07-09T00:00:00Z"));
    expect(readFreshLearningPreflight({ learningPreflight: probe }, new Date("2026-07-11T00:00:01Z"))).toBeNull();
  });

  it.each(["127.0.0.1", "10.0.0.1", "172.16.4.2", "192.168.1.1", "169.254.2.1", "::1", "fd00::1", "ff00::", "ff02::1"])("recognizes private or reserved address %s", (address) => {
    expect(isPrivateAddress(address)).toBe(true);
  });

  it.each([
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "0::ffff:7f00:1",
    "0:0:0:0::ffff:7f00:1",
    "0:0:0:0:0:ffff:7f00:1"
  ])("rejects private IPv4-mapped IPv6 address %s", (address) => {
    expect(isPrivateAddress(address)).toBe(true);
  });

  it.each(["0:0:0:0:0:0:0:0", "0:0:0:0:0:0:0:1"])("rejects expanded IPv6 loopback or unspecified address %s", (address) => {
    expect(isPrivateAddress(address)).toBe(true);
  });

  it("keeps a public IPv4-mapped IPv6 address public", () => {
    expect(isPrivateAddress("::ffff:808:808")).toBe(false);
  });

  it("accepts a bracketed public literal IPv6 URL without a DNS lookup", async () => {
    await expect(resolvePublicCandidateUrl("https://[2606:4700:4700::1111]/register")).resolves.toMatchObject({
      addresses: [{ address: "2606:4700:4700::1111" }]
    });
  });
});
