import { describe, expect, it, vi } from "vitest";
import { ProjectExecutionReconciliationService } from "./project-execution-reconciliation.service";

describe("ProjectExecutionReconciliationService", () => {
  it("projects canonical outcomes from the project boundary without engine callbacks", async () => {
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      projectRun: {
        findUnique: vi.fn()
          .mockResolvedValueOnce({ projectId: "project-1" })
          .mockResolvedValueOnce({
            id: "run-1",
            projectId: "project-1",
            sequence: 1,
            status: "running",
            executionOwner: "vnext",
            project: { id: "project-1", status: "running", requiredLinks: 1, placementPolicy: "strict_only" },
            placementConveyors: [],
          }),
        findFirst: vi.fn(async () => ({ id: "run-1" })),
        update: vi.fn(async () => ({})),
      },
      placement: {
        findMany: vi.fn(async () => []),
      },
      placementEvidence: {
        findMany: vi.fn(async () => [{
          id: "evidence-1",
          placementConveyorAttempts: [{ conveyor: { targetLink: { projectId: "project-1" } } }],
        }]),
      },
      placementConveyor: { update: vi.fn(async () => ({})) },
      project: { update: vi.fn(async () => ({})) },
    };
    const prisma = {
      projectRun: {
        findMany: vi.fn()
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([{ id: "run-1" }]),
      },
      $queryRaw: vi.fn(async () => []),
      $transaction: vi.fn(async (work: (client: typeof tx) => unknown) => work(tx)),
    };
    const service = new ProjectExecutionReconciliationService(prisma as never);

    await expect(service.reconcile()).resolves.toBe(1);
    expect(tx.projectRun.update).toHaveBeenCalledWith({
      where: { id: "run-1" },
      data: { status: "completed", completedAt: expect.any(Date), executionReconciledAt: expect.any(Date) },
    });
    expect(tx.project.update).toHaveBeenCalledWith({ where: { id: "project-1" }, data: { status: "completed" } });
  });

  it("continues after one run fails so later reconciliation is not starved", async () => {
    const prisma = {
      projectRun: {
        findMany: vi.fn()
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([{ id: "run-failing" }, { id: "run-next" }]),
      },
      $queryRaw: vi.fn(async () => []),
      $transaction: vi.fn()
        .mockRejectedValueOnce(Object.assign(new Error("retry"), { code: "SERIALIZATION_FAILURE" }))
        .mockResolvedValueOnce("running"),
    };
    const service = new ProjectExecutionReconciliationService(prisma as never);

    await expect(service.reconcile()).resolves.toBe(1);
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
  });

  it("recovers stale unadmitted project runs from the project-owned boundary", async () => {
    const createdAt = new Date("2026-08-19T00:00:00.000Z");
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      projectRun: {
        findUnique: vi.fn(async () => ({
          id: "run-1", projectId: "project-1", executionOwner: "vnext",
          executionAdmittedAt: null, status: "queued", createdAt,
          project: { status: "queued" },
        })),
        update: vi.fn(async () => ({})),
        findFirst: vi.fn(async () => ({ id: "run-1" })),
      },
      placementConveyor: { updateMany: vi.fn(async () => ({ count: 2 })) },
      domainJourney: { findMany: vi.fn(async () => []) },
      project: { updateMany: vi.fn(async () => ({ count: 1 })) },
    };
    const prisma = {
      projectRun: {
        findMany: vi.fn()
          .mockResolvedValueOnce([{ id: "run-1", projectId: "project-1" }])
          .mockResolvedValueOnce([]),
      },
      $queryRaw: vi.fn(async () => []),
      $transaction: vi.fn(async (work: (client: typeof tx) => unknown) => work(tx)),
    };
    const service = new ProjectExecutionReconciliationService(prisma as never);

    await expect(service.reconcile()).resolves.toBe(1);
    expect(tx.placementConveyor.updateMany).toHaveBeenCalledWith({
      where: { projectRunId: "run-1", status: "ADMISSION_PENDING" },
      data: { status: "STOPPED", stopRequestedAt: expect.any(Date) },
    });
    expect(tx.projectRun.update).toHaveBeenCalledWith({
      where: { id: "run-1" },
      data: { status: "manual_review", executionReconciledAt: expect.any(Date) },
    });
  });

  it.each([
    ["queued", "queued", "batch-live", 0],
    ["queued", "queued", null, 1],
    ["paused", "paused", "batch-live", 0],
    ["stopped", "stopped", "batch-live", 0],
    ["queued", "stopped", "batch-live", 0],
  ] as const)("checks live research and lifecycle authority (%s / %s / %s)", async (runStatus, projectStatus, liveBatchId, recovered) => {
    const tx = {
      $executeRaw: vi.fn(async () => 1),
      projectRun: {
        findUnique: vi.fn(async () => ({
          id: "run-1", projectId: "project-1", executionOwner: "vnext", executionAdmittedAt: null,
          status: runStatus, createdAt: new Date(0), project: { status: projectStatus },
        })),
        findFirst: vi.fn(async () => ({ id: "run-1" })),
        update: vi.fn(async () => ({})),
      },
      domainJourney: { findMany: vi.fn(async () => [{ siteId: "site-1", failureCode: "research_batch:batch-live" }]) },
      adapterFactoryBatch: { findFirst: vi.fn(async () => liveBatchId ? { id: liveBatchId } : null) },
      placementConveyor: { updateMany: vi.fn(async () => ({ count: 1 })) },
      project: { updateMany: vi.fn(async () => ({ count: 1 })) },
    };
    const prisma = {
      projectRun: { findMany: vi.fn().mockResolvedValueOnce([{ id: "run-1", projectId: "project-1" }]).mockResolvedValueOnce([]) },
      $queryRaw: vi.fn(async () => []),
      $transaction: vi.fn(async (work: (client: typeof tx) => unknown) => work(tx)),
    };
    await expect(new ProjectExecutionReconciliationService(prisma as never).reconcile()).resolves.toBe(recovered);
    expect(tx.projectRun.update).toHaveBeenCalledTimes(recovered);
    expect(tx.placementConveyor.updateMany).toHaveBeenCalledTimes(recovered);
    if (runStatus !== "queued" || projectStatus !== "queued") {
      expect(tx.domainJourney.findMany).not.toHaveBeenCalled();
      expect(tx.adapterFactoryBatch.findFirst).not.toHaveBeenCalled();
    } else {
      expect(tx.domainJourney.findMany).toHaveBeenCalledWith({
        where: { projectId: "project-1", runId: "run-1", status: "RESEARCH_QUEUED" },
        select: { siteId: true, failureCode: true },
      });
      expect(tx.adapterFactoryBatch.findFirst).toHaveBeenCalledWith({
        where: {
          status: { in: ["approved", "running"] }, stopRequestedAt: null, finishedAt: null,
          AND: [
            { OR: [{ id: "batch-live", sites: { some: { siteId: "site-1" } } }] },
            { OR: [{ updatedAt: { gt: expect.any(Date) } }, { events: { some: { createdAt: { gt: expect.any(Date) } } } }] },
          ],
        },
        select: { id: true },
      });
    }
  });

  it("reconciles a late terminal signal after a run entered manual review", async () => {
    const prisma = {
      projectRun: {
        findMany: vi.fn()
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([]),
      },
      $queryRaw: vi.fn(async () => [{ id: "run-late" }]),
      $transaction: vi.fn(async () => "completed"),
    };
    const service = new ProjectExecutionReconciliationService(prisma as never);

    await expect(service.reconcile()).resolves.toBe(1);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });
});
