import { describe, expect, it } from "vitest";
import { nextSiteMetrics, siteSuccessRate } from "./site-metrics";

describe("site metrics", () => {
  it("tracks success rate and moving average duration", () => {
    const first = nextSiteMetrics(null, { outcome: "succeeded", durationMs: 10_000 });
    const second = nextSiteMetrics(first, { outcome: "manual_review", durationMs: 20_000 });

    expect(second).toMatchObject({
      totalRuns: 2,
      successfulRuns: 1,
      failedRuns: 1,
      manualReviewFailures: 1,
      averageDurationMs: 15_000,
      fastestDurationMs: 10_000,
      slowestDurationMs: 20_000
    });
    expect(siteSuccessRate(second)).toBe(50);
  });

  it("keeps the previous average when a run has no measured duration", () => {
    const current = nextSiteMetrics(null, { outcome: "succeeded", durationMs: 12_000 });
    const next = nextSiteMetrics(current, { outcome: "retrying", durationMs: null });

    expect(next.totalRuns).toBe(2);
    expect(next.retryableFailures).toBe(1);
    expect(next.averageDurationMs).toBe(12_000);
    expect(next.lastDurationMs).toBeNull();
  });
});
