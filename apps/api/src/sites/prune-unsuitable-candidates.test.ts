import { describe, expect, it } from "vitest";
import {
  assertPruneUnsuitableEnvironment,
  decideUnsuitableCandidatePrune,
  planUnsuitableCandidatePrune,
  PRUNE_UNSUITABLE_PRODUCTION_CONFIRMATION,
  type PruneUnsuitableCandidateSnapshot
} from "./prune-unsuitable-candidates";

const now = new Date("2026-07-17T12:00:00.000Z");

type CaptchaEvidenceOverride = {
  analysis?: Record<string, unknown>;
  site?: NonNullable<PruneUnsuitableCandidateSnapshot["site"]>;
};

function candidate(overrides: Partial<PruneUnsuitableCandidateSnapshot> = {}): PruneUnsuitableCandidateSnapshot {
  return {
    id: "candidate-1",
    domain: "www.example.com",
    status: "added",
    testStatus: "not_started",
    queuedTests: 0,
    passedTests: 0,
    failedTests: 0,
    manualReviewTests: 0,
    jobIds: [],
    learningAttemptCount: 0,
    analysis: {
      capabilities: { captchaDetected: false },
      learningPreflight: {
        version: 1,
        strategyVersion: 2,
        status: "terminal_blocked",
        score: 0,
        checkedAt: "2026-07-16T12:00:00.000Z",
        reason: "No current registration or direct-submission form",
        signals: []
      }
    },
    draftSchema: {},
    scenario: { schema: {}, lastSmokeStatus: null, lastSmokeJobId: null, checkRunCount: 0 },
    site: {
      requiresCaptcha: false,
      publicLinkClass: null,
      publicLinkReason: null,
      publicLinkVerifiedAt: null,
      publicLinkSourceJobId: null,
      jobCount: 0,
      placementCount: 0,
      checkRunCount: 0,
      cmsCanaryRunItemCount: 0
    },
    ...overrides
  };
}

describe("unsuitable candidate prune plan", () => {
  it("requires the exact production confirmation phrase", () => {
    expect(() => assertPruneUnsuitableEnvironment({ NODE_ENV: "production" })).toThrow(/PRUNE_UNSUITABLE_PRODUCTION_CONFIRM/);
    expect(() => assertPruneUnsuitableEnvironment({
      NODE_ENV: "production",
      PRUNE_UNSUITABLE_PRODUCTION_CONFIRM: "delete_confirmed_unsuitable"
    })).toThrow(/PRUNE_UNSUITABLE_PRODUCTION_CONFIRM/);
    expect(assertPruneUnsuitableEnvironment({
      NODE_ENV: "production",
      PRUNE_UNSUITABLE_PRODUCTION_CONFIRM: PRUNE_UNSUITABLE_PRODUCTION_CONFIRMATION
    })).toEqual({ production: true });
    expect(assertPruneUnsuitableEnvironment({ NODE_ENV: "development" })).toEqual({ production: false });
  });

  it("plans only a fresh exact v2 terminal hard-route result", () => {
    expect(decideUnsuitableCandidatePrune(candidate(), now)).toMatchObject({ eligible: true, normalizedDomain: "example.com" });

    const outdated = candidate({
      analysis: {
        learningPreflight: {
          version: 1, strategyVersion: 1, status: "terminal_blocked", checkedAt: now.toISOString(), reason: "HTTP 404", signals: []
        }
      }
    });
    expect(decideUnsuitableCandidatePrune(outdated, now).reasons).toContain("preflight_not_strategy_v2");
  });

  it.each([
    ["persisted site requirement", { site: { ...candidate().site!, requiresCaptcha: true } }],
    ["detected CAPTCHA capability", { analysis: { capabilities: { captchaDetected: true } } }],
    ["detected bot challenge capability", { analysis: { capabilities: { botChallengeDetected: true } } }],
    ["exact registration blocker", { analysis: { registrationMap: { blockers: [{ type: "captcha" }] } } }],
    ["exact MyBB image-CAPTCHA contract", { analysis: { registrationMap: { extendedRegistration: { kind: "mybb_standard_image_captcha_v1" } } } }],
    ["previous registration CAPTCHA failure", { analysis: { registrationProbe: { status: "failed", errorType: "captcha" } } }]
  ] as Array<[string, CaptchaEvidenceOverride]>)("never plans factual CAPTCHA candidates (%s)", (_label, override) => {
    const baseline = candidate();
    const value = candidate({
      analysis: {
        ...baseline.analysis as Record<string, unknown>,
        ...(override.analysis ?? {})
      },
      ...(override.site ? { site: override.site } : {})
    });
    expect(decideUnsuitableCandidatePrune(value, now).reasons).toContain("captcha_requirement");
  });

  it("does not treat generic CAPTCHA metadata or policy text as an actual challenge", () => {
    const value = candidate({
      analysis: {
        capabilities: { captchaDetected: false, botChallengeDetected: false },
        learningPreflight: {
          version: 1, strategyVersion: 2, status: "terminal_blocked", score: 0,
          checkedAt: now.toISOString(), reason: "Public posting is unavailable", signals: ["captcha"]
        },
        admission: {
          policy: "CAPTCHA deferred by deterministic non-CAPTCHA policy",
          captchaProvider: "capmonster",
          fallbackProvider: "capguru",
          requiresCaptcha: false
        }
      },
      draftSchema: {
        retryPolicy: { nonRetryableErrorTypes: ["captcha"] },
        supportedCaptchaProviders: ["capmonster", "capguru"]
      },
      scenario: {
        schema: { metadata: { captchaMode: "provider_available" } },
        lastSmokeStatus: null,
        lastSmokeJobId: null,
        checkRunCount: 0
      }
    });

    expect(decideUnsuitableCandidatePrune(value, now)).toMatchObject({ eligible: true, reasons: [] });
  });

  it("does not convert a bare preflight policy message into CAPTCHA evidence", () => {
    const value = candidate({
      analysis: {
        capabilities: { captchaDetected: false },
        learningPreflight: {
          version: 1, strategyVersion: 2, status: "terminal_blocked", score: 0,
          checkedAt: now.toISOString(), reason: "CAPTCHA deferred by deterministic non-CAPTCHA policy", signals: ["captcha"]
        }
      }
    });

    expect(decideUnsuitableCandidatePrune(value, now).reasons).not.toContain("captcha_requirement");
    expect(decideUnsuitableCandidatePrune(value, now).reasons).toContain("terminal_evidence_not_hard_no_public_route");
  });

  it("keeps non-route terminal reasons and stale probes", () => {
    const unsupported = candidate({
      analysis: {
        learningPreflight: {
          version: 1, strategyVersion: 2, status: "terminal_blocked", score: 10,
          checkedAt: now.toISOString(), reason: "Unsupported required field detected", signals: []
        }
      }
    });
    expect(decideUnsuitableCandidatePrune(unsupported, now).reasons).toContain("terminal_evidence_not_hard_no_public_route");

    const stale = candidate({
      analysis: {
        learningPreflight: {
          version: 1, strategyVersion: 2, status: "terminal_blocked", score: 0,
          checkedAt: "2026-06-01T00:00:00.000Z", reason: "HTTP 410", signals: []
        }
      }
    });
    expect(decideUnsuitableCandidatePrune(stale, now).reasons).toContain("preflight_not_current");
  });

  it("keeps candidates with registration, mapping, placement or verified-link history", () => {
    expect(decideUnsuitableCandidatePrune(candidate({ testStatus: "failed" }), now).reasons).toContain("candidate_workflow_history");
    expect(decideUnsuitableCandidatePrune(candidate({ learningAttemptCount: 1 }), now).reasons).toContain("candidate_workflow_history");
    expect(decideUnsuitableCandidatePrune(candidate({ site: { ...candidate().site!, jobCount: 1 } }), now).reasons).toContain("site_or_scenario_workflow_history");
    expect(decideUnsuitableCandidatePrune(candidate({ site: { ...candidate().site!, publicLinkVerifiedAt: now } }), now).reasons).toContain("verified_public_link");
  });

  it("deduplicates domains and refuses a partial domain purge", () => {
    const safe = candidate({ id: "safe", domain: "example.com" });
    const protectedSibling = candidate({ id: "protected", domain: "www.example.com", status: "testing" });
    const plan = planUnsuitableCandidatePrune([safe, protectedSibling], now);
    expect(plan.planned).toEqual([]);
    expect(plan.skipped).toEqual(expect.arrayContaining([
      { id: "safe", domain: "example.com", reason: "same_domain_has_protected_candidate" },
      { id: "protected", domain: "example.com", reason: "candidate_status:testing" }
    ]));
  });
});
