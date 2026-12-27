import { describe, expect, it } from "vitest";
import { getCandidateQueueReadinessReasons, hasCandidateQueueSlot } from "./site-candidate-queue-readiness";

const input = {
  requestedTests: 1,
  routes: new Set(["test_ready"] as const),
  captchaAllowlistDomains: new Set<string>()
};

describe("site candidate queue readiness", () => {
  it("accepts a test-ready candidate with an owned target and free test slot", () => {
    const candidate = buildCandidate();

    expect(getCandidateQueueReadinessReasons(candidate, input)).toEqual([]);
    expect(hasCandidateQueueSlot(candidate, input)).toBe(true);
  });

  it("rejects reserved targets and exhausted test budgets", () => {
    expect(hasCandidateQueueSlot(buildCandidate({ targetUrl: "https://example.com/page" }), input)).toBe(false);
    expect(hasCandidateQueueSlot({ ...buildCandidate(), manualReviewTests: 1 }, input)).toBe(false);
  });

  it("returns the analyzer route reasons for a non-queueable candidate", () => {
    const candidate = buildCandidate({ analysis: null });

    expect(getCandidateQueueReadinessReasons(candidate, input)).toContain("route_not_selected:manual_retry");
  });

  it("admits noindex candidates to a placement-only capable queue", () => {
    const candidate = buildCandidate();
    candidate.analysis = {
      ...(candidate.analysis as Record<string, unknown>),
      capabilities: { indexingBlockedDetected: true }
    };

    expect(getCandidateQueueReadinessReasons(candidate, input)).toEqual([]);
  });
});

function buildCandidate(overrides: { targetUrl?: string; analysis?: unknown | null } = {}) {
  return {
    domain: "candidate.example",
    analysis:
      overrides.analysis === undefined
        ? {
            registrationMap: {
              mode: "registration",
              blockers: [],
              fields: {
                email: { source: "detected", selector: "#email" },
                password: { source: "detected", selector: "#password" },
                description: { source: "detected" },
                link: { source: "detected" }
              }
            },
            capabilities: {}
          }
        : overrides.analysis,
    requestedTests: 1,
    queuedTests: 0,
    passedTests: 0,
    failedTests: 0,
    manualReviewTests: 0,
    batch: { targetUrl: overrides.targetUrl ?? "https://owned-target.example/page" }
  };
}
