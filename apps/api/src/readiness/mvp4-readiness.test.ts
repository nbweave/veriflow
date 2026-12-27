import { describe, expect, it, vi } from "vitest";
import { getMvp4Readiness } from "./mvp4-readiness";

describe("getMvp4Readiness", () => {
  it("blocks intake candidates that became active without operator promotion", async () => {
    const prisma = {
      siteIntakeCandidate: {
        findMany: vi.fn(async () => [
          candidate({
            status: "passed",
            testStatus: "passed",
            site: { id: "site-1", domain: "example.com", status: "active", placements: [] },
            scenario: { id: "scenario-1", status: "active", lastSmokeStatus: "succeeded" }
          })
        ]),
        groupBy: vi.fn(async () => [])
      }
    };

    const summary = await getMvp4Readiness(prisma as never, { now: new Date("2026-06-22T13:00:00.000Z") });

    expect(summary.issues).toContainEqual(expect.objectContaining({ code: "mvp4_active_without_candidate_promotion", severity: "blocker" }));
  });

  it("does not block a failed intake candidate when another scenario made the site active", async () => {
    const prisma = {
      siteIntakeCandidate: {
        findMany: vi.fn(async () => [
          candidate({
            status: "manual_review",
            testStatus: "manual_review",
            manualReviewTests: 1,
            site: { id: "site-1", domain: "example.com", status: "active", placements: [] },
            scenario: { id: "scenario-1", status: "candidate", lastSmokeStatus: "failed" }
          })
        ]),
        groupBy: vi.fn(async () => [])
      }
    };

    const summary = await getMvp4Readiness(prisma as never, { now: new Date("2026-06-22T13:00:00.000Z") });

    expect(summary.counts.activeWithoutPromotion).toBe(0);
    expect(summary.issues.map((issue) => issue.code)).not.toContain("mvp4_active_without_candidate_promotion");
    expect(summary.issues).toContainEqual(expect.objectContaining({ code: "mvp4_candidates_need_manual_review", severity: "warning" }));
  });

  it("blocks promoted candidates without all requested tests passing", async () => {
    const prisma = {
      siteIntakeCandidate: {
        findMany: vi.fn(async () => [
          candidate({
            status: "promoted",
            testStatus: "passed",
            requestedTests: 10,
            passedTests: 9
          })
        ]),
        groupBy: vi.fn(async () => [])
      }
    };

    const summary = await getMvp4Readiness(prisma as never, { now: new Date("2026-06-22T13:00:00.000Z") });

    expect(summary.issues).toContainEqual(expect.objectContaining({ code: "mvp4_promoted_without_required_tests", severity: "blocker" }));
  });

  it("accepts a promoted candidate when a succeeded Placement supersedes the smoke-test quota", async () => {
    const prisma = {
      siteIntakeCandidate: {
        findMany: vi.fn(async () => [candidate({
          status: "promoted",
          testStatus: "passed",
          requestedTests: 10,
          passedTests: 1,
          site: { id: "site-1", domain: "example.com", status: "active", placements: [placement()] }
        })]),
        groupBy: vi.fn(async () => [])
      }
    };

    const summary = await getMvp4Readiness(prisma as never, { now: new Date("2026-06-22T13:00:00.000Z") });

    expect(summary.counts.promotedWithoutTests).toBe(0);
    expect(summary.issues.map((issue) => issue.code)).not.toContain("mvp4_promoted_without_required_tests");
  });

  it("does not let an incoherent succeeded Placement bypass the smoke-test quota", async () => {
    const prisma = {
      siteIntakeCandidate: {
        findMany: vi.fn(async () => [candidate({
          status: "promoted",
          testStatus: "passed",
          requestedTests: 10,
          passedTests: 1,
          site: {
            id: "site-1",
            domain: "example.com",
            status: "active",
            placements: [placement({ job: { ...placement().job, status: "manual_review" } })]
          }
        })]),
        groupBy: vi.fn(async () => [])
      }
    };

    const summary = await getMvp4Readiness(prisma as never, { now: new Date("2026-06-22T13:00:00.000Z") });

    expect(summary.issues).toContainEqual(expect.objectContaining({ code: "mvp4_promoted_without_required_tests" }));
  });

  it("warns when candidates require manual review", async () => {
    const prisma = {
      siteIntakeCandidate: {
        findMany: vi.fn(async () => [candidate({ status: "manual_review", testStatus: "manual_review", manualReviewTests: 1 })]),
        groupBy: vi.fn(async () => [{ status: "manual_review", testStatus: "manual_review", _count: { _all: 1 } }])
      }
    };

    const summary = await getMvp4Readiness(prisma as never, { now: new Date("2026-06-22T13:00:00.000Z") });

    expect(summary.issues).toContainEqual(expect.objectContaining({ code: "mvp4_candidates_need_manual_review", severity: "warning" }));
  });

  it("accepts registration-map analysis v3 as modern intake analysis", async () => {
    const prisma = {
      siteIntakeCandidate: {
        findMany: vi.fn(async () => [
          candidate({
            analysis: {
              version: 3,
              source: "html_fetch",
              registrationMap: {
                version: 1,
                registrationUrl: "https://example.com/register"
              }
            }
          })
        ]),
        groupBy: vi.fn(async () => [])
      }
    };

    const summary = await getMvp4Readiness(prisma as never, { now: new Date("2026-06-22T13:00:00.000Z") });

    expect(summary.counts.legacyUrlOnlyAnalysis).toBe(0);
    expect(summary.issues.map((issue) => issue.code)).not.toContain("mvp4_legacy_url_only_analysis");
  });
});

function candidate(overrides: Omit<Partial<ReturnType<typeof candidateBase>>, "analysis"> & { analysis?: unknown }) {
  return { ...candidateBase(), ...overrides };
}

function candidateBase() {
  return {
    id: "candidate-1",
    domain: "example.com",
    status: "added",
    testStatus: "not_started",
    requestedTests: 10,
    queuedTests: 0,
    passedTests: 0,
    failedTests: 0,
    manualReviewTests: 0,
    updatedAt: new Date("2026-06-22T12:50:00.000Z"),
    analysis: { version: 2, source: "html_fetch", stages: [] },
    draftSchema: { kind: "playwright_steps" },
    siteId: "site-1",
    scenarioId: "scenario-1",
    site: { id: "site-1", domain: "example.com", status: "manual_review", placements: [] as Array<ReturnType<typeof placement>> },
    scenario: { id: "scenario-1", status: "candidate", lastSmokeStatus: null as string | null }
  };
}

type PlacementFixture = ReturnType<typeof placementBase>;
type PlacementOverrides = Omit<Partial<PlacementFixture>, "site" | "job"> & {
  site?: Partial<PlacementFixture["site"]>;
  job?: Partial<PlacementFixture["job"]>;
};

function placement(overrides: PlacementOverrides = {}): PlacementFixture {
  const base = placementBase();
  return {
    ...base,
    ...overrides,
    site: { ...base.site, ...overrides.site },
    job: { ...base.job, ...overrides.job }
  };
}

function placementBase() {
  return {
    id: "placement-1",
    siteId: "site-1",
    projectId: "project-1",
    status: "succeeded",
    site: { id: "site-1" },
    job: {
      siteId: "site-1",
      projectId: "project-1",
      status: "succeeded" as "succeeded" | "manual_review",
      purpose: "authenticated_placement" as const
    }
  };
}
