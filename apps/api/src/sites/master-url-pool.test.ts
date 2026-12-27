import { describe, expect, it } from "vitest";
import {
  extractMasterUrlPool,
  masterBatchSource,
  qualifyMasterCandidate,
  summarizeMasterQualification,
  type MasterQualificationCandidate
} from "./master-url-pool";

describe("master URL pool qualification", () => {
  it("extracts, normalizes, deduplicates and limits by unique domain", () => {
    const input = [
      "Ignored docs link https://docs.example/before",
      "SOURCE URL POOL",
      "https://www.Example.com/profile?utm_source=mail&b=2&a=1#top",
      "https://example.com/profile?a=1&b=2",
      "https://second.example/register»",
      "https://second.example/other",
      "https://third.example/path."
    ].join("\n");

    const selection = extractMasterUrlPool(input, 2);

    expect(selection.sourceUrls).toBe(5);
    expect(selection.uniqueUrls).toBe(4);
    expect(selection.uniqueDomains).toBe(3);
    expect(selection.selected.map((entry) => [entry.domain, entry.normalizedUrl])).toEqual([
      ["example.com", "https://example.com/profile?a=1&b=2"],
      ["second.example", "https://second.example/register"]
    ]);
    expect(masterBatchSource("master_500_sites_v1", selection.selected)).toMatch(/^master_500_sites_v1:first2:[a-f0-9]{16}$/);
  });

  it("applies offset after domain deduplication", () => {
    const selection = extractMasterUrlPool([
      "SOURCE URL POOL",
      "https://a.example/register",
      "https://a.example/other",
      "https://b.example/register",
      "https://c.example/register"
    ].join("\n"), 2, 1);

    expect(selection.selected.map((entry) => entry.domain)).toEqual(["b.example", "c.example"]);
  });

  it("classifies existing active rows separately from read-only qualification work", () => {
    const result = qualifyMasterCandidate(candidate("active", {}, { siteStatus: "active", candidateStatus: "duplicate" }));

    expect(result.classification).toBe("existing_active");
  });

  it("marks typed CAPTCHA with a sitekey as ready with CAPTCHA approval", () => {
    const result = qualifyMasterCandidate(candidate("captcha", {
      registrationMap: registrationMap({
        blockers: [{ type: "captcha", severity: "manual_review", message: "CAPTCHA" }],
        fields: {
          email: detected("#email"),
          password: detected("#password")
        },
        genericExactRegistration: {
          kind: "generic_exact_v1",
          tokenCaptcha: {
            kind: "recaptcha_v2",
            siteKey: "site-key"
          }
        }
      }),
      capabilities: capabilities({
        registrationFormDetected: true,
        captchaDetected: true
      })
    }));

    expect(result.classification).toBe("ready_with_captcha");
    expect(result.captchaType).toBe("recaptcha_v2");
    expect(result.captchaSitekeyPresent).toBe(true);
  });

  it("blocks missing registration as missing exact contract", () => {
    const result = qualifyMasterCandidate(candidate("missing-registration", {
      registrationMap: registrationMap({
        blockers: [{ type: "missing_registration_form", severity: "manual_review", message: "missing" }]
      }),
      capabilities: capabilities({ registrationFormDetected: false })
    }));

    expect(result.classification).toBe("blocked_missing_exact_contract");
    expect(result.route).toBe("manual_retry");
  });

  it("flags exact registration with no placement surface as missing exact contract", () => {
    const result = qualifyMasterCandidate(candidate("surface-missing", {
      registrationMap: registrationMap({
        fields: {
          email: detected("#email"),
          password: detected("#password")
        }
      }),
      capabilities: capabilities({
        registrationFormDetected: true
      })
    }, { url: "https://surface-missing.example/account/create" }));

    expect(result.classification).toBe("blocked_missing_exact_contract");
  });

  it("classifies read-only candidates with registration and profile surface as ready after email verification", () => {
    const now = new Date("2026-07-20T12:00:00.000Z");
    const result = qualifyMasterCandidate(candidate("ready", {
      learningPreflight: {
        version: 1,
        status: "viable",
        score: 80,
        checkedAt: now.toISOString(),
        reason: "Actionable public placement path detected",
        signals: ["reachable_html", "registration_form", "profile_url", "link_field"]
      },
      registrationMap: registrationMap({
        registrationUrl: "https://ready.example/register",
        fields: {
          email: detected("#email"),
          password: detected("#password"),
          link: detected("#website")
        },
        postRegistration: {
          emailConfirmation: { status: "likely_required", instruction: "Confirm by email." },
          profile: { status: "profile_url_detected", url: "https://ready.example/u/demo", instruction: "Profile" },
          placement: {
            strategy: "detected_selectors",
            descriptionSelector: "",
            linkSelector: "#website",
            publishSelector: "button[type=submit]",
            successCheck: "authenticated_reload"
          }
        }
      }),
      capabilities: capabilities({
        registrationFormDetected: true,
        profileUrlDetected: true,
        linkFieldDetected: true,
        emailConfirmationLikely: true
      })
    }), now);

    expect(result.classification).toBe("ready_after_email_verification");
    expect(result.emailVerification).toBe("likely_required");
    expect(result.publicCapable).toBe(true);
    expect(result.persistedFallbackCapable).toBe(true);
    expect(result.surfaces).toContain("Website/Homepage");
  });

  it("summarizes first wave and CAPTCHA cost from the classified set", () => {
    const summary = summarizeMasterQualification([
      candidate("ready", {
        learningPreflight: freshPreflight("viable"),
        registrationMap: registrationMap({
          fields: { email: detected("#email"), password: detected("#password"), link: detected("#website") },
          postRegistration: {
            emailConfirmation: { status: "possible", instruction: "maybe" },
            profile: { status: "profile_url_detected", url: "https://ready.example/u/demo", instruction: "Profile" },
            placement: { linkSelector: "#website", descriptionSelector: "", publishSelector: "button", successCheck: "reload" }
          }
        }),
        capabilities: capabilities({ registrationFormDetected: true, profileUrlDetected: true, linkFieldDetected: true })
      }),
      candidate("captcha", {
        registrationMap: registrationMap({ blockers: [{ type: "captcha", severity: "manual_review", message: "captcha" }] }),
        capabilities: capabilities({ captchaDetected: true })
      })
    ], { captchaMaxCostUsd: 1.5 });

    expect(summary.classification.ready_no_captcha).toBe(1);
    expect(summary.classification.blocked_missing_exact_contract).toBe(1);
    expect(summary.estimatedCaptchaCount).toBe(0);
    expect(summary.estimatedCaptchaMaxCostUsd).toBe(0);
    expect(summary.firstActivationWave.map((item) => item.domain)).toEqual(["ready.example"]);
  });
});

function candidate(
  id: string,
  analysis: Record<string, unknown>,
  options: { siteStatus?: string; candidateStatus?: string; url?: string } = {}
): MasterQualificationCandidate {
  const url = options.url ?? `https://${id}.example/profile`;
  return {
    id,
    domain: new URL(url).hostname.replace(/^www\./, ""),
    url,
    status: options.candidateStatus ?? "added",
    analysis,
    draftSchema: { kind: "playwright_steps", steps: [] },
    site: { status: options.siteStatus ?? "candidate", requiresCaptcha: false },
    scenario: { schema: { kind: "playwright_steps", steps: [] }, lastSmokeStatus: null }
  };
}

function registrationMap(overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    mode: "registration",
    entryUrl: "https://candidate.example/",
    registrationUrl: "https://candidate.example/register",
    source: "html_fetch",
    confidence: "high",
    discoveredEntryLinks: [],
    fields: {},
    postRegistration: {
      emailConfirmation: { status: "not_detected", instruction: "No email confirmation detected." },
      profile: { status: "needs_discovery_after_registration", instruction: "Discover after registration." },
      placement: {
        descriptionSelector: "",
        linkSelector: "",
        publishSelector: "",
        successCheck: ""
      }
    },
    blockers: [],
    instructions: [],
    verification: {
      requiredPassedTests: 1,
      smokeRequired: true,
      promotionGate: "operator"
    },
    ...overrides
  };
}

function capabilities(overrides: Record<string, unknown> = {}) {
  return {
    registrationFormDetected: false,
    emailConfirmationLikely: false,
    profileUrlDetected: false,
    descriptionFieldDetected: false,
    linkFieldDetected: false,
    captchaDetected: false,
    botChallengeDetected: false,
    indexingBlockedDetected: false,
    publicPostingUnavailableDetected: false,
    authWallDetected: false,
    unsupportedRequiredFieldDetected: false,
    ...overrides
  };
}

function detected(selector: string) {
  return { selector, source: "detected" };
}

function freshPreflight(status: string) {
  return {
    version: 1,
    status,
    score: 80,
    checkedAt: "2026-07-20T12:00:00.000Z",
    reason: "test",
    signals: []
  };
}
