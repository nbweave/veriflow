import { describe, expect, it, vi } from "vitest";
import { buildJobWhere, canonicalJobStatus, JobsService } from "./jobs.service";

describe("jobs client-facing filters", () => {
  it("excludes scenario smoke jobs by default", () => {
    expect(buildJobWhere()).toEqual({
      NOT: {
        selectionReason: {
          startsWith: "scenario_smoke:"
        }
      }
    });
  });

  it("keeps the project filter while excluding smoke jobs", () => {
    expect(buildJobWhere("project-1")).toEqual({
      projectId: "project-1",
      NOT: {
        selectionReason: {
          startsWith: "scenario_smoke:"
        }
      }
    });
  });

  it("includes smoke jobs only when explicitly requested", () => {
    expect(buildJobWhere("project-1", true)).toEqual({ projectId: "project-1" });
  });
});

describe("generic job retry safety", () => {
  it("fails closed before loading or mutating any historical job", async () => {
    const prisma = {
      job: {
        findUnique: vi.fn(),
        update: vi.fn()
      },
      $transaction: vi.fn()
    };
    const service = new JobsService(prisma as never);

    await expect(service.retry("historical-job-1")).rejects.toThrow("LEGACY_JOB_RETRY_DISABLED");
    expect(prisma.job.findUnique).not.toHaveBeenCalled();
    expect(prisma.job.update).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});


describe("canonical job visibility", () => {
  it("keeps verified evidence successful after the parent is stopped", () => {
    expect(canonicalJobStatus({ status: "TERMINAL", outcome: null, verifiedPublic: true, conveyor: { status: "STOPPED", projectRun: { status: "stopped" } } })).toBe("succeeded");
  });
  it.each([["paused", "paused"], ["stopped", "cancelled"], ["manual_review", "manual_review"]])("projects pending work from a %s parent as %s", (parent, expected) => {
    expect(canonicalJobStatus({ status: "PENDING", outcome: null, verifiedPublic: false, conveyor: { status: "RUNNING", projectRun: { status: parent! } } })).toBe(expected);
  });
  it("returns the latest attempt without credential or mailbox data", async () => {
    const base = { conveyorId: "c1", inputIndex: 0, status: "PENDING", verifiedPublic: false, outcome: null, blockerCode: null, stage: "QUEUED", costUsd: 0,
      domain: "public.example", placementEvidence: null, conveyor: { status: "RUNNING", projectRun: { status: "running", project: { id: "p1", number: "P1" } }, targetLink: { url: "https://target.example", anchor: null } } };
    const findMany = vi.fn().mockResolvedValue([{ ...base, id: "new", attemptNumber: 2 }, { ...base, id: "old", attemptNumber: 1 }]);
    const rows = await new JobsService({ placementConveyorAttempt: { findMany } } as never).listCanonical("p1");
    expect(rows.map((row) => row.id)).toEqual(["new"]);
    expect(findMany.mock.calls[0]![0].where.conveyor.projectRun).toEqual({ projectId: "p1" });
    expect(JSON.stringify(findMany.mock.calls[0]![0])).not.toMatch(/secret|emailAccount|proxyEndpoint/i);
  });
});
