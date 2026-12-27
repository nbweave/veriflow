import { afterEach, describe, expect, it, vi } from "vitest";
import { CrowdDispatchService, crowdWriteCapabilities } from "./crowd-dispatch.service";

describe("Crowd controlled-write capabilities", () => {
  afterEach(() => {
    delete process.env.CROWD_WRITE_ENABLED;
    delete process.env.PLACEMENT_MUTATION_ENABLED;
    delete process.env.CROWD_WRITE_ALLOWED_SITE_IDS;
  });

  it("is fail-closed by default", () => {
    expect(crowdWriteCapabilities("site-1", "discourse-posts-v1")).toMatchObject({
      shadowMode: true,
      externalWriteEnabled: false,
      queueEnabled: false,
      defaultDisabled: true
    });
  });

  it("requires the exact site allowlist and supported adapter", () => {
    process.env.PLACEMENT_MUTATION_ENABLED = "true";
    process.env.CROWD_WRITE_ALLOWED_SITE_IDS = "site-1,site-2";
    expect(crowdWriteCapabilities("site-1", "discourse-posts-v1").queueEnabled).toBe(true);
    expect(crowdWriteCapabilities("site-3", "discourse-posts-v1").queueEnabled).toBe(false);
    expect(crowdWriteCapabilities("site-1", "unknown-adapter").queueEnabled).toBe(false);
  });

  it("does not let the retired crowd-write flag grant placement authority", () => {
    process.env.CROWD_WRITE_ENABLED = "true";
    process.env.CROWD_WRITE_ALLOWED_SITE_IDS = "site-1";
    expect(crowdWriteCapabilities("site-1", "discourse-posts-v1").queueEnabled).toBe(false);
  });

  it("routes every new approved snapshot through VNext instead of creating a legacy Job", async () => {
    const vnext = { queuePlan: vi.fn(async () => ({ projectRunId: "run-1", conveyorsCreated: 1 })) };
    const queue = { assertCanAcceptPlacementJobs: vi.fn(), addPlacementJob: vi.fn() };
    const service = new CrowdDispatchService({} as never, queue as never, {} as never, vnext as never);

    await expect(service.queuePlan("plan-1", "operator-1")).resolves.toEqual({ projectRunId: "run-1", conveyorsCreated: 1 });
    expect(vnext.queuePlan).toHaveBeenCalledWith("plan-1", "operator-1");
    expect(queue.assertCanAcceptPlacementJobs).not.toHaveBeenCalled();
    expect(queue.addPlacementJob).not.toHaveBeenCalled();
  });

  it("acquires the point-of-no-return checkpoint with an attempt-scoped CAS", async () => {
    const tx = {
      job: { findUnique: vi.fn(async () => ({ status: "running", attempt: 1 })) },
      crowdDispatchOutbox: {
        findUnique: vi.fn(async () => ({ id: "outbox-1", planId: "plan-1", state: "ready", mutationStartedAt: null, mutationAttempt: null })),
        updateMany: vi.fn(async () => ({ count: 1 }))
      },
      auditEvent: { create: vi.fn(async () => ({})) },
      $executeRaw: vi.fn(async () => 1)
    };
    const prisma = { $transaction: vi.fn(async (task: (client: typeof tx) => Promise<unknown>) => task(tx)) };
    const service = new CrowdDispatchService(prisma as never, {} as never, {} as never, {} as never);
    const internals = service as unknown as {
      loadPlanTx: (...args: unknown[]) => Promise<unknown>;
      preflightFailureTx: (...args: unknown[]) => Promise<unknown>;
    };
    vi.spyOn(internals, "loadPlanTx").mockResolvedValue({ id: "plan-1" });
    vi.spyOn(internals, "preflightFailureTx").mockResolvedValue(null);

    await expect(service.startMutation("job-1", 1)).resolves.toMatchObject({ allowed: true, replayed: false });
    expect(tx.crowdDispatchOutbox.updateMany).toHaveBeenCalledWith({
      where: { id: "outbox-1", state: "ready", mutationStartedAt: null },
      data: { state: "dispatching", mutationStartedAt: expect.any(Date), mutationAttempt: 1, attemptCount: { increment: 1 } }
    });
  });

  it("denies the mutation checkpoint to a later reconciliation attempt", async () => {
    const tx = {
      job: { findUnique: vi.fn(async () => ({ status: "running", attempt: 2 })) },
      crowdDispatchOutbox: {
        findUnique: vi.fn(async () => ({
          id: "outbox-1",
          planId: "plan-1",
          state: "dispatching",
          mutationStartedAt: new Date("2026-07-23T00:00:00.000Z"),
          mutationAttempt: 1
        }))
      },
      $executeRaw: vi.fn(async () => 1)
    };
    const prisma = { $transaction: vi.fn(async (task: (client: typeof tx) => Promise<unknown>) => task(tx)) };
    const service = new CrowdDispatchService(prisma as never, {} as never, {} as never, {} as never);

    await expect(service.startMutation("job-1", 2)).rejects.toMatchObject({
      response: expect.objectContaining({ code: "crowd_mutation_already_started" })
    });
  });

  it("queues read-only reconciliation with the same Job ID", async () => {
    const tx = { job: { updateMany: vi.fn(async () => ({ count: 1 })) } };
    const prisma = {
      crowdDispatchOutbox: {
        findMany: vi.fn(async () => [{ id: "outbox-1", jobId: "job-1" }]),
        update: vi.fn(async () => ({}))
      },
      $transaction: vi.fn(async (task: (client: typeof tx) => Promise<unknown>) => task(tx))
    };
    const queue = { legacyPlacementQueueEnabled: vi.fn(() => true), addPlacementJob: vi.fn(async () => ({})) };
    const service = new CrowdDispatchService(prisma as never, queue as never, {} as never, {} as never);

    await expect(service.processReconciliations(1)).resolves.toEqual({ processed: 1, queued: 1 });
    expect(queue.addPlacementJob).toHaveBeenCalledWith("job-1", { removeOnComplete: true, removeOnFail: false });
    expect(tx.job.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: "job-1", status: "manual_review" }),
      data: expect.objectContaining({ status: "queued", finalReason: "crowd_read_only_reconcile" })
    }));
  });
});
