import { describe, expect, it, vi } from "vitest";
import { getMvp3Readiness } from "./mvp3-readiness";

describe("getMvp3Readiness", () => {
  it("blocks recent errors without diagnostics", async () => {
    const prisma = {
      site: { findMany: vi.fn(async () => []) },
      siteCheckRun: {
        findMany: vi.fn(async () => []),
        groupBy: vi.fn(async () => [])
      },
      errorRecord: {
        findMany: vi.fn(async () => [
          {
            id: "error-1",
            siteId: "site-1",
            jobId: "job-1",
            stage: "profile",
            type: "runtime",
            diagnosticClass: null,
            repairRecommendation: null,
            diagnosticsSource: null,
            createdAt: new Date("2026-06-22T12:00:00.000Z")
          }
        ])
      }
    };

    const summary = await getMvp3Readiness(prisma as never, { now: new Date("2026-06-22T13:00:00.000Z") });

    expect(summary.issues).toContainEqual(expect.objectContaining({ code: "mvp3_errors_without_diagnostics", severity: "blocker" }));
  });

  it("warns when runnable sites have stale checks", async () => {
    const prisma = {
      site: {
        findMany: vi.fn(async () => [
          {
            id: "site-1",
            domain: "example.com",
            lastCheckedAt: new Date("2026-06-20T12:00:00.000Z"),
            checkRuns: []
          }
        ])
      },
      siteCheckRun: {
        findMany: vi.fn(async () => [{ id: "check-1", siteId: "site-2", status: "succeeded", trigger: "manual", createdAt: new Date("2026-06-22T12:00:00.000Z") }]),
        groupBy: vi.fn(async () => [{ status: "succeeded", _count: { _all: 1 } }])
      },
      errorRecord: { findMany: vi.fn(async () => []) }
    };

    const summary = await getMvp3Readiness(prisma as never, {
      now: new Date("2026-06-22T13:00:00.000Z"),
      maxCheckAgeHours: 24
    });

    expect(summary.issues).toContainEqual(expect.objectContaining({ code: "mvp3_stale_site_checks", severity: "warning" }));
  });
});
