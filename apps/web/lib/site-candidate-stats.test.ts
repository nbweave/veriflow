import { describe, expect, it } from "vitest";
import { buildCandidateStats, type CandidateStatsRow } from "./site-candidate-stats";

describe("site candidate stats", () => {
  it("does not report promoted provenance rows as pending review", () => {
    const rows: CandidateStatsRow[] = Array.from({ length: 8 }, () => ({
      candidate: { status: "promoted" },
      route: { route: "active_candidate" }
    }));

    expect(buildCandidateStats(rows)).toMatchObject({
      total: 8,
      pending: 0,
      promoted: 8
    });
  });

  it("keeps non-promoted admission work in the pending count", () => {
    const rows: CandidateStatsRow[] = [
      { candidate: { status: "promoted" }, route: { route: "active_candidate" } },
      { candidate: { status: "added" }, route: { route: "test_ready" } },
      { candidate: { status: "manual_review" }, route: { route: "manual_retry" } },
      { candidate: { status: "testing" }, route: { route: "captcha_review" } }
    ];

    expect(buildCandidateStats(rows)).toEqual({
      total: 4,
      pending: 3,
      promoted: 1,
      testReady: 1,
      manualReview: 1,
      captcha: 1
    });
  });
});
