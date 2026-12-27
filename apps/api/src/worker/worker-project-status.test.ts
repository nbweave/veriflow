import { ProjectPlacementPolicy } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import {
  buildCompletedPlacementWhere,
  isProjectJobReservation,
  reconcilePlacementJobProjectStatusTx,
  resolveProjectStatus,
  resolveProjectStatusAfterWorkerError
} from "../projects/project-placement-status";

describe("worker project completion quality policy", () => {
  it("does not reserve an unverified historical succeeded job", () => {
    expect(isProjectJobReservation(ProjectPlacementPolicy.strict_only, {
      status: "succeeded",
      placement: {
        status: "succeeded",
        publicLinkClass: "strict_dofollow",
        publicLinkReason: null,
        publicLinkVerifiedAt: null
      }
    })).toBe(false);
    expect(isProjectJobReservation(ProjectPlacementPolicy.strict_only, {
      status: "running",
      placement: null
    })).toBe(true);
    expect(isProjectJobReservation(ProjectPlacementPolicy.strict_only, {
      status: "succeeded",
      placement: {
        status: "succeeded",
        publicLinkClass: "strict_dofollow",
        publicLinkReason: "verified",
        publicLinkVerifiedAt: new Date("2026-07-16T12:00:00.000Z")
      }
    })).toBe(true);
  });

  it("counts only an exactly verified strict placement for a strict project", async () => {
    const placementFindMany = vi.fn(async () => [placementResult()]);
    const jobCount = vi.fn()
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(0);

    await expect(resolveProjectStatus(
      { placement: { findMany: placementFindMany }, placementEvidence: { findMany: vi.fn(async () => []) }, job: { count: jobCount } } as never,
      "project-strict",
      1,
      ProjectPlacementPolicy.strict_only
    )).resolves.toBe("completed");

    expect(placementFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ projectId: { in: ["project-strict"] }, publicLinkClass: "strict_dofollow" }),
    }));
  });

  it("does not count whitespace-only public evidence", async () => {
    const jobCount = vi.fn()
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(0);

    await expect(resolveProjectStatus(
      {
        placement: {
          findMany: vi.fn(async () => [placementResult({ publicLinkReason: "   " })])
        },
        placementEvidence: { findMany: vi.fn(async () => []) },
        job: { count: jobCount }
      } as never,
      "project-whitespace",
      1,
      ProjectPlacementPolicy.strict_only
    )).resolves.toBe("insufficient_sites");
  });

  it("allows all explicit public placement classes for an opted-in project", async () => {
    const placementFindMany = vi.fn(async () => [
      placementResult({ projectId: "project-placement-only", publicLinkReason: "verified strict" }),
      placementResult({ id: "placement-2", projectId: "project-placement-only", publicLinkClass: "public_nofollow", publicLinkReason: "verified nofollow" }),
    ]);
    const jobCount = vi.fn()
      .mockResolvedValueOnce(0)
      .mockResolvedValueOnce(0);

    await expect(resolveProjectStatus(
      { placement: { findMany: placementFindMany }, placementEvidence: { findMany: vi.fn(async () => []) }, job: { count: jobCount } } as never,
      "project-placement-only",
      2,
      ProjectPlacementPolicy.allow_placement_only
    )).resolves.toBe("completed");

    expect(placementFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        projectId: { in: ["project-placement-only"] },
        publicLinkClass: { in: ["strict_dofollow", "public_nofollow", "non_indexable"] },
      }),
    }));
    expect(buildCompletedPlacementWhere(
      "project-placement-only",
      ProjectPlacementPolicy.allow_placement_only
    )).toEqual({
      projectId: "project-placement-only",
      status: "succeeded",
      publicLinkVerifiedAt: { not: null },
      publicLinkReason: { notIn: [""] },
      publicLinkClass: { in: ["strict_dofollow", "public_nofollow", "non_indexable"] },
      NOT: {
        publicLinkReason: {
          startsWith: "Backfilled from exact historical",
          mode: "insensitive"
        }
      }
    });
  });

  it("does not let an error callback complete a strict project from ineligible placements", async () => {
    const placementFindMany = vi.fn(async () => []);

    await expect(resolveProjectStatusAfterWorkerError(
      { placement: { findMany: placementFindMany }, placementEvidence: { findMany: vi.fn(async () => []) } } as never,
      "project-strict-error",
      1,
      ProjectPlacementPolicy.strict_only,
      "manual_review"
    )).resolves.toBe("manual_review");

    expect(placementFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ projectId: { in: ["project-strict-error"] } }),
    }));
  });

  it("reconciles a delayed verifier finalization through the placement job project", async () => {
    const projectUpdate = vi.fn(async (input) => input);
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      job: {
        findUnique: vi.fn(async () => ({
          projectId: "project-delayed",
          project: { requiredLinks: 1, placementPolicy: ProjectPlacementPolicy.strict_only }
        })),
        count: vi.fn(async () => 0)
      },
      placement: {
        findMany: vi.fn(async () => [placementResult({ projectId: "project-delayed" })])
      },
      placementEvidence: { findMany: vi.fn(async () => []) },
      project: { update: projectUpdate }
    };

    await expect(reconcilePlacementJobProjectStatusTx(tx as never, "job-delayed"))
      .resolves.toBe("completed");

    expect(tx.job.findUnique).toHaveBeenCalledWith({
      where: { id: "job-delayed" },
      select: {
        projectId: true,
        project: { select: { requiredLinks: true, placementPolicy: true } }
      }
    });
    expect(projectUpdate).toHaveBeenCalledWith({
      where: { id: "project-delayed" },
      data: { status: "completed" }
    });
  });
});

function placementResult(overrides: Record<string, unknown> = {}) {
  const projectId = String(overrides.projectId ?? "project-strict");
  const siteId = String(overrides.siteId ?? "site-1");
  return {
    id: "placement-1",
    projectId,
    siteId,
    sourceLane: "INCUMBENT",
    status: "succeeded",
    publicLinkClass: "strict_dofollow",
    publicLinkReason: "verified",
    publicLinkVerifiedAt: new Date("2026-07-16T12:00:00.000Z"),
    site: { id: siteId, status: "active" },
    job: { projectId, siteId, status: "succeeded", purpose: "production_placement" },
    ...overrides,
  };
}
