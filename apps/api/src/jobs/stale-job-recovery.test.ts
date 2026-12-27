import { describe, expect, it, vi } from "vitest";
import { hasRunnablePlacementQueueJob, recoverStaleJobs, releaseOrphanedReservedEmails } from "./stale-job-recovery-runner";
import { resolveOrphanedQueuedJobRecovery, resolveOrphanedRetryingJobRecovery, resolveStaleJobRecovery } from "./stale-job-recovery";

describe("stale job recovery", () => {
  const now = new Date("2026-06-22T12:00:00.000Z");

  it("releases only stale reserved mailboxes that were never attached to a job", async () => {
    const prisma = {
      emailAccount: {
        findMany: vi.fn().mockResolvedValue([{ id: "email-orphan" }]),
        updateMany: vi.fn().mockResolvedValue({ count: 1 })
      }
    };

    await expect(releaseOrphanedReservedEmails(prisma as never, { now })).resolves.toBe(1);
    expect(prisma.emailAccount.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        status: "reserved",
        jobs: { none: {} },
        resourceLeases: { none: expect.objectContaining({ status: "active" }) }
      })
    }));
    expect(prisma.emailAccount.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: { status: "available", projectId: null }
    }));
  });

  it("does not recover jobs that have not exceeded timeout", () => {
    expect(
      resolveStaleJobRecovery(
        {
          attempt: 1,
          maxAttempts: 3,
          timeoutSeconds: 180,
          startedAt: new Date("2026-06-22T11:58:00.000Z")
        },
        now
      )
    ).toEqual({ stale: false, nextStatus: null, reason: null });
  });

  it("marks stale jobs retrying while attempts remain", () => {
    expect(
      resolveStaleJobRecovery(
        {
          attempt: 1,
          maxAttempts: 3,
          timeoutSeconds: 60,
          startedAt: new Date("2026-06-22T11:58:00.000Z")
        },
        now
      )
    ).toMatchObject({ stale: true, nextStatus: "retrying" });
  });

  it("moves stale jobs to dead_letter after max attempts", () => {
    expect(
      resolveStaleJobRecovery(
        {
          attempt: 3,
          maxAttempts: 3,
          timeoutSeconds: 60,
          startedAt: new Date("2026-06-22T11:58:00.000Z")
        },
        now
      )
    ).toMatchObject({ stale: true, nextStatus: "dead_letter" });
  });

  it("does not recover fresh retrying jobs", () => {
    expect(
      resolveOrphanedRetryingJobRecovery(
        {
          attempt: 1,
          maxAttempts: 3,
          updatedAt: new Date("2026-06-22T11:59:50.000Z")
        },
        now,
        30_000
      )
    ).toEqual({ stale: false, nextStatus: null, reason: null });
  });

  it("requeues orphaned retrying jobs while attempts remain", () => {
    expect(
      resolveOrphanedRetryingJobRecovery(
        {
          attempt: 1,
          maxAttempts: 3,
          updatedAt: new Date("2026-06-22T11:58:00.000Z")
        },
        now,
        30_000
      )
    ).toMatchObject({ stale: true, nextStatus: "retrying" });
  });

  it("moves orphaned retrying jobs to dead_letter after max attempts", () => {
    expect(
      resolveOrphanedRetryingJobRecovery(
        {
          attempt: 3,
          maxAttempts: 3,
          updatedAt: new Date("2026-06-22T11:58:00.000Z")
        },
        now,
        30_000
      )
    ).toMatchObject({ stale: true, nextStatus: "dead_letter" });
  });

  it("identifies only stale queued jobs as orphan recovery candidates", () => {
    expect(resolveOrphanedQueuedJobRecovery({ updatedAt: new Date("2026-06-22T11:59:50.000Z") }, now, 30_000)).toEqual({ stale: false, reason: null });
    expect(resolveOrphanedQueuedJobRecovery({ updatedAt: new Date("2026-06-22T11:58:00.000Z") }, now, 30_000)).toMatchObject({ stale: true });
  });

  it("keeps only runnable BullMQ entries from blocking retrying job recovery", async () => {
    const waitingJob = {
      getState: vi.fn(async () => "waiting"),
      remove: vi.fn(async () => undefined)
    };
    const failedJob = {
      getState: vi.fn(async () => "failed"),
      remove: vi.fn(async () => undefined)
    };

    await expect(hasRunnablePlacementQueueJob(waitingJob)).resolves.toBe(true);
    expect(waitingJob.remove).not.toHaveBeenCalled();

    await expect(hasRunnablePlacementQueueJob(failedJob)).resolves.toBe(false);
    expect(failedJob.remove).toHaveBeenCalledOnce();
  });

  it("removes delayed entries scheduled implausibly far in the future", async () => {
    const delayedJob = {
      timestamp: now.getTime() - 60_000,
      delay: 3 * 24 * 60 * 60 * 1000,
      getState: vi.fn(async () => "delayed"),
      remove: vi.fn(async () => undefined)
    };

    await expect(hasRunnablePlacementQueueJob(delayedJob, { now, maxFutureDelayMs: 60 * 60 * 1000 })).resolves.toBe(false);
    expect(delayedJob.remove).toHaveBeenCalledOnce();
  });

  it("keeps a short intentional queue delay runnable", async () => {
    const delayedJob = {
      timestamp: now.getTime(),
      delay: 30_000,
      getState: vi.fn(async () => "delayed"),
      remove: vi.fn(async () => undefined)
    };

    await expect(hasRunnablePlacementQueueJob(delayedJob, { now, maxFutureDelayMs: 60 * 60 * 1000 })).resolves.toBe(true);
    expect(delayedJob.remove).not.toHaveBeenCalled();
  });

  it("never blindly retries a stale Crowd job after its mutation checkpoint", async () => {
    const crowdJob = {
      id: "crowd-job-1",
      projectId: "project-1",
      siteId: "site-1",
      purpose: "crowd_forum_placement",
      attempt: 1,
      maxAttempts: 1,
      timeoutSeconds: 60,
      startedAt: new Date("2026-06-22T11:58:00.000Z"),
      updatedAt: new Date("2026-06-22T11:58:00.000Z"),
      project: { number: "CROWD-1" }
    };
    const tx = {
      crowdDispatchOutbox: {
        findUnique: vi.fn(async () => ({ id: "outbox-1", planId: "plan-1", mutationStartedAt: new Date("2026-06-22T11:58:30.000Z") })),
        update: vi.fn(async () => ({}))
      },
      crowdPlacementPlan: { update: vi.fn(async () => ({})) },
      errorRecord: { create: vi.fn(async () => ({})) },
      job: { updateMany: vi.fn(async () => ({ count: 1 })) },
      project: { update: vi.fn(async () => ({})) },
      resourceLease: { updateMany: vi.fn(async () => ({ count: 1 })) }
    };
    const prisma = {
      job: { findMany: vi.fn().mockResolvedValueOnce([crowdJob]).mockResolvedValueOnce([]).mockResolvedValueOnce([]) },
      $transaction: vi.fn(async (task: (client: typeof tx) => Promise<unknown>) => task(tx))
    };
    const requeue = vi.fn(async () => undefined);

    const result = await recoverStaleJobs(prisma as never, requeue, { now });

    expect(requeue).not.toHaveBeenCalled();
    expect(tx.job.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: crowdJob.id, status: "running", attempt: 1 }),
      data: expect.objectContaining({ status: "manual_review", finalReason: "crowd_stale_reconcile_required" })
    });
    expect(tx.crowdDispatchOutbox.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ state: "dispatching", reconcileRequiredAt: now })
    }));
    expect(result.recovered).toContainEqual(expect.objectContaining({ jobId: crowdJob.id, nextStatus: "manual_review" }));
  });

  it("terminalizes stale legacy work and releases its lease without requeue after cutover", async () => {
    const staleJob = {
      id: "legacy-job-1",
      projectId: "project-1",
      siteId: "site-1",
      emailAccountId: "email-1",
      purpose: "placement",
      attempt: 1,
      maxAttempts: 3,
      timeoutSeconds: 60,
      startedAt: new Date("2026-06-22T11:58:00.000Z"),
      updatedAt: new Date("2026-06-22T11:58:00.000Z"),
      selectionReason: "learning_attempt:attempt-1",
      project: { number: "LEGACY-1" }
    };
    const tx = {
      errorRecord: { create: vi.fn(async () => ({})) },
      job: { updateMany: vi.fn(async () => ({ count: 1 })) },
      project: { update: vi.fn(async () => ({})) },
      emailAccount: { update: vi.fn(async () => ({})) },
      resourceLease: { updateMany: vi.fn(async () => ({ count: 1 })) },
      siteScenario: { updateMany: vi.fn(async () => ({ count: 0 })) },
      learningAttempt: { updateMany: vi.fn(async () => ({ count: 1 })) }
    };
    const prisma = {
      job: {
        findMany: vi.fn().mockResolvedValueOnce([staleJob]).mockResolvedValueOnce([]).mockResolvedValueOnce([])
      },
      $transaction: vi.fn(async (task: (client: typeof tx) => Promise<unknown>) => task(tx))
    };
    const requeue = vi.fn(async () => undefined);

    const result = await recoverStaleJobs(prisma as never, requeue, { now, allowRequeue: false });

    expect(requeue).not.toHaveBeenCalled();
    expect(tx.job.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: staleJob.id, status: "running", attempt: 1 }),
      data: expect.objectContaining({ status: "manual_review", finishedAt: now })
    });
    expect(tx.resourceLease.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "released", reason: "legacy_placement_execution_retired" })
    }));
    expect(tx.learningAttempt.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: "attempt-1" }),
      data: expect.objectContaining({ status: "terminal_blocked" })
    }));
    expect(result.recovered).toContainEqual(expect.objectContaining({
      jobId: staleJob.id,
      nextStatus: "manual_review"
    }));
  });

  it("cancels an undispatched queued legacy job and returns its reserved resources after cutover", async () => {
    const queuedJob = {
      id: "legacy-queued-1",
      projectId: "project-1",
      siteId: "site-1",
      emailAccountId: "email-1",
      attempt: 0,
      selectionReason: null,
      updatedAt: new Date("2026-06-22T11:58:00.000Z"),
      project: { number: "LEGACY-QUEUED-1" }
    };
    const tx = {
      job: { updateMany: vi.fn(async () => ({ count: 1 })) },
      errorRecord: { create: vi.fn(async () => ({})) },
      project: { update: vi.fn(async () => ({})) },
      emailAccount: { updateMany: vi.fn(async () => ({ count: 1 })) },
      resourceLease: { updateMany: vi.fn(async () => ({ count: 1 })) },
      siteScenario: { updateMany: vi.fn(async () => ({ count: 0 })) }
    };
    const prisma = {
      job: {
        findMany: vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([queuedJob])
      },
      $transaction: vi.fn(async (task: (client: typeof tx) => Promise<unknown>) => task(tx))
    };
    const requeue = vi.fn(async () => undefined);

    const result = await recoverStaleJobs(prisma as never, requeue, {
      now,
      allowRequeue: false,
      queuedStaleAfterMs: 30_000
    });

    expect(requeue).not.toHaveBeenCalled();
    expect(tx.job.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: queuedJob.id, status: "queued", attempt: 0 }),
      data: expect.objectContaining({ status: "cancelled", finishedAt: now })
    });
    expect(tx.emailAccount.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: { status: "available", projectId: null }
    }));
    expect(tx.resourceLease.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "released", reason: "legacy_placement_execution_retired" })
    }));
    expect(result.recovered).toContainEqual(expect.objectContaining({
      jobId: queuedJob.id,
      nextStatus: "cancelled"
    }));
  });

  it("keeps previously dispatched Crowd reconciliation work in manual review after cutover", async () => {
    const queuedJob = {
      id: "crowd-reconcile-queued-1",
      projectId: "project-1",
      siteId: "site-1",
      purpose: "crowd_forum_placement",
      attempt: 1,
      selectionReason: null,
      updatedAt: new Date("2026-06-22T11:58:00.000Z"),
      project: { number: "CROWD-RECONCILE-1" }
    };
    const tx = {
      job: { updateMany: vi.fn(async () => ({ count: 1 })) },
      errorRecord: { create: vi.fn(async () => ({})) },
      project: { update: vi.fn(async () => ({})) },
      resourceLease: { updateMany: vi.fn(async () => ({ count: 1 })) },
      siteScenario: { updateMany: vi.fn(async () => ({ count: 0 })) },
      crowdDispatchOutbox: { update: vi.fn() }
    };
    const prisma = {
      job: {
        findMany: vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([queuedJob])
      },
      $transaction: vi.fn(async (task: (client: typeof tx) => Promise<unknown>) => task(tx))
    };

    const result = await recoverStaleJobs(prisma as never, vi.fn(), {
      now,
      allowRequeue: false,
      queuedStaleAfterMs: 30_000
    });

    expect(tx.job.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "manual_review" })
    }));
    expect(tx.crowdDispatchOutbox.update).not.toHaveBeenCalled();
    expect(result.recovered).toContainEqual(expect.objectContaining({
      jobId: queuedJob.id,
      nextStatus: "manual_review",
      reason: expect.stringContaining("manual reconciliation")
    }));
  });

  it("does not overwrite a worker result that wins the stale-recovery CAS", async () => {
    const staleJob = {
      id: "completed-during-recovery",
      projectId: "project-1",
      siteId: "site-1",
      purpose: "placement",
      attempt: 1,
      maxAttempts: 3,
      timeoutSeconds: 60,
      startedAt: new Date("2026-06-22T11:58:00.000Z"),
      updatedAt: new Date("2026-06-22T11:58:00.000Z"),
      selectionReason: null,
      project: { number: "CAS-1" }
    };
    const tx = {
      job: { updateMany: vi.fn(async () => ({ count: 0 })) },
      errorRecord: { create: vi.fn() },
      resourceLease: { updateMany: vi.fn() }
    };
    const prisma = {
      job: {
        findMany: vi.fn().mockResolvedValueOnce([staleJob]).mockResolvedValueOnce([]).mockResolvedValueOnce([])
      },
      $transaction: vi.fn(async (task: (client: typeof tx) => Promise<unknown>) => task(tx))
    };

    const result = await recoverStaleJobs(prisma as never, vi.fn(), { now, allowRequeue: false });

    expect(tx.errorRecord.create).not.toHaveBeenCalled();
    expect(tx.resourceLease.updateMany).not.toHaveBeenCalled();
    expect(result.recovered).toEqual([]);
  });

  it("requeues an orphaned retrying job that is missing from BullMQ", async () => {
    const tx = {
      job: { updateMany: vi.fn(async () => ({ count: 1 })) },
      errorRecord: { create: vi.fn(async () => ({})) },
      project: { update: vi.fn(async () => ({})) }
    };
    const prisma = {
      job: {
        findMany: vi
          .fn()
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([
            {
              id: "job-1",
              projectId: "project-1",
              attempt: 1,
              maxAttempts: 3,
              timeoutSeconds: 180,
              updatedAt: new Date("2026-06-22T11:58:00.000Z"),
              project: { number: "AUTO-1" }
            }
          ])
          .mockResolvedValueOnce([])
      },
      $transaction: vi.fn(async (task: (client: typeof tx) => Promise<unknown>) => task(tx))
    };
    const requeue = vi.fn(async () => undefined);
    const hasQueueJob = vi.fn(async () => false);

    const result = await recoverStaleJobs(prisma as never, requeue, {
      now,
      retryDelayMs: 10_000,
      retryingStaleAfterMs: 30_000,
      hasQueueJob
    });

    expect(hasQueueJob).toHaveBeenCalledWith("job-1");
    expect(requeue).toHaveBeenCalledWith("job-1", 10_000);
    expect(tx.job.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "job-1", status: "retrying", attempt: 1 }),
      data: expect.objectContaining({ queuedAt: now })
    });
    expect(tx.project.update).toHaveBeenCalledWith({
      where: { id: "project-1" },
      data: { status: "running" }
    });
    expect(result.recovered).toEqual([
      expect.objectContaining({
        jobId: "job-1",
        projectNumber: "AUTO-1",
        nextStatus: "retrying"
      })
    ]);
  });

  it("does not enqueue a retry when another writer wins the retrying-job CAS", async () => {
    const retryingJob = {
      id: "retry-cas-lost",
      projectId: "project-1",
      attempt: 1,
      maxAttempts: 3,
      timeoutSeconds: 180,
      updatedAt: new Date("2026-06-22T11:58:00.000Z"),
      project: { number: "RETRY-CAS-1" }
    };
    const tx = { job: { updateMany: vi.fn(async () => ({ count: 0 })) } };
    const prisma = {
      job: {
        findMany: vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([retryingJob]).mockResolvedValueOnce([])
      },
      $transaction: vi.fn(async (task: (client: typeof tx) => Promise<unknown>) => task(tx))
    };
    const requeue = vi.fn();

    const result = await recoverStaleJobs(prisma as never, requeue, {
      now,
      retryingStaleAfterMs: 30_000,
      hasQueueJob: async () => false
    });

    expect(requeue).not.toHaveBeenCalled();
    expect(result.recovered).toEqual([]);
  });

  it("dead-letters a retrying job after bounded queue recovery attempts", async () => {
    const retryingJob = {
      id: "job-retry-exhausted",
      projectId: "project-1",
      siteId: "site-1",
      attempt: 1,
      maxAttempts: 3,
      timeoutSeconds: 180,
      updatedAt: new Date("2026-06-22T11:58:00.000Z"),
      project: { number: "AUTO-RETRY-EXHAUSTED" }
    };
    const tx = {
      errorRecord: { create: vi.fn(async () => ({})) },
      job: { updateMany: vi.fn(async () => ({ count: 1 })) },
      project: { update: vi.fn(async () => ({})) },
      resourceLease: { updateMany: vi.fn(async () => ({ count: 0 })) }
    };
    const prisma = {
      job: {
        findMany: vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([retryingJob]).mockResolvedValueOnce([])
      },
      errorRecord: { count: vi.fn(async () => 10) },
      $transaction: vi.fn(async (task: (client: typeof tx) => Promise<unknown>) => task(tx))
    };
    const requeue = vi.fn(async () => undefined);

    const result = await recoverStaleJobs(prisma as never, requeue, {
      now,
      retryingStaleAfterMs: 30_000,
      retryingRecoveryMaxAttempts: 10,
      queuedRecoveryWindowMs: 60 * 60 * 1000,
      hasQueueJob: async () => false
    });

    expect(requeue).not.toHaveBeenCalled();
    expect(tx.job.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "job-retry-exhausted", status: "retrying", attempt: 1 }),
      data: expect.objectContaining({ status: "dead_letter", finishedAt: now })
    });
    expect(tx.errorRecord.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ type: "worker_retry_queue_missing" })
    }));
    expect(result.recovered).toContainEqual(expect.objectContaining({
      jobId: "job-retry-exhausted",
      nextStatus: "dead_letter",
      reason: expect.stringContaining("recovery exhausted")
    }));
  });

  it("does not requeue retrying jobs that are still present in BullMQ", async () => {
    const prisma = {
      job: {
        findMany: vi
          .fn()
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([
            {
              id: "job-1",
              projectId: "project-1",
              attempt: 1,
              maxAttempts: 3,
              timeoutSeconds: 180,
              updatedAt: new Date("2026-06-22T11:58:00.000Z"),
              project: { number: "AUTO-1" }
            }
          ])
          .mockResolvedValueOnce([])
      },
      project: {
        update: vi.fn(async () => ({}))
      }
    };
    const requeue = vi.fn(async () => undefined);

    const result = await recoverStaleJobs(prisma as never, requeue, {
      now,
      retryingStaleAfterMs: 30_000,
      hasQueueJob: async () => true
    });

    expect(requeue).not.toHaveBeenCalled();
    expect(prisma.project.update).not.toHaveBeenCalled();
    expect(result.recovered).toEqual([]);
  });

  it("requeues a stale queued DB job that is missing from BullMQ", async () => {
    const queuedJob = {
      id: "job-queued",
      projectId: "project-1",
      siteId: "site-1",
      attempt: 0,
      selectionReason: null,
      updatedAt: new Date("2026-06-22T11:58:00.000Z"),
      project: { number: "LEARN-1" }
    };
    const jobUpdateMany = vi.fn(async () => ({ count: 1 }));
    const prisma = {
      job: {
        findMany: vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([queuedJob])
      },
      $transaction: vi.fn(async (task: (tx: unknown) => Promise<unknown>) =>
        task({
          job: { updateMany: jobUpdateMany },
          errorRecord: { create: vi.fn(async () => ({})) },
          project: { update: vi.fn(async () => ({})) }
        })
      )
    };
    const requeue = vi.fn(async () => undefined);

    const result = await recoverStaleJobs(prisma as never, requeue, {
      now,
      retryDelayMs: 10_000,
      queuedStaleAfterMs: 30_000,
      hasQueueJob: async () => false
    });

    expect(requeue).toHaveBeenCalledWith("job-queued", 10_000);
    expect(jobUpdateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "job-queued", status: "queued", attempt: 0 }),
      data: { queuedAt: now, finalReason: null, writerId: "stale-job-recovery-runner", sourceLane: "INCUMBENT" }
    });
    expect(result.recovered).toContainEqual(expect.objectContaining({ jobId: "job-queued", nextStatus: "queued" }));
  });

  it("does not enqueue queued work when another writer wins the queued-job CAS", async () => {
    const queuedJob = {
      id: "queued-cas-lost",
      projectId: "project-1",
      siteId: "site-1",
      attempt: 0,
      selectionReason: null,
      updatedAt: new Date("2026-06-22T11:58:00.000Z"),
      project: { number: "QUEUED-CAS-1" }
    };
    const tx = { job: { updateMany: vi.fn(async () => ({ count: 0 })) } };
    const prisma = {
      job: {
        findMany: vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([queuedJob])
      },
      $transaction: vi.fn(async (task: (client: typeof tx) => Promise<unknown>) => task(tx))
    };
    const requeue = vi.fn();

    const result = await recoverStaleJobs(prisma as never, requeue, {
      now,
      queuedStaleAfterMs: 30_000,
      hasQueueJob: async () => false
    });

    expect(requeue).not.toHaveBeenCalled();
    expect(result.recovered).toEqual([]);
  });

  it("dead-letters a queued DB job after bounded queue-missing recovery attempts", async () => {
    const queuedJob = {
      id: "job-exhausted",
      projectId: "project-1",
      siteId: "site-1",
      emailAccountId: "email-1",
      attempt: 0,
      selectionReason: "scenario_smoke:scenario-1",
      updatedAt: new Date("2026-06-22T11:58:00.000Z"),
      project: { number: "AUTO-EXHAUSTED" }
    };
    const tx = {
      job: { updateMany: vi.fn(async () => ({ count: 1 })) },
      errorRecord: { create: vi.fn(async () => ({})) },
      project: { update: vi.fn(async () => ({})) },
      emailAccount: { updateMany: vi.fn(async () => ({ count: 1 })) },
      resourceLease: { updateMany: vi.fn(async () => ({ count: 1 })) },
      siteScenario: { updateMany: vi.fn(async () => ({ count: 1 })) }
    };
    const prisma = {
      job: {
        findMany: vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([queuedJob])
      },
      errorRecord: { count: vi.fn(async () => 10) },
      $transaction: vi.fn(async (task: (client: typeof tx) => Promise<unknown>) => task(tx))
    };
    const requeue = vi.fn(async () => undefined);

    const result = await recoverStaleJobs(prisma as never, requeue, {
      now,
      queuedStaleAfterMs: 30_000,
      queuedRecoveryMaxAttempts: 10,
      queuedRecoveryWindowMs: 60 * 60 * 1000,
      hasQueueJob: async () => false
    });

    expect(requeue).not.toHaveBeenCalled();
    expect(tx.job.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "job-exhausted", status: "queued", attempt: 0 }),
      data: expect.objectContaining({ status: "dead_letter", finishedAt: now })
    });
    expect(tx.errorRecord.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ type: "worker_queued_job_missing_exhausted" })
    }));
    expect(tx.emailAccount.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: { status: "available", projectId: null }
    }));
    expect(tx.resourceLease.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "released", reason: "queued_job_recovery_exhausted" })
    }));
    expect(tx.siteScenario.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ lastSmokeStatus: "failed" })
    }));
    expect(result.recovered).toContainEqual(expect.objectContaining({
      jobId: "job-exhausted",
      nextStatus: "dead_letter"
    }));
  });

  it("does not duplicate a queued DB job that still exists in BullMQ", async () => {
    const prisma = {
      job: {
        findMany: vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([
          {
            id: "job-queued",
            projectId: "project-1",
            siteId: "site-1",
            updatedAt: new Date("2026-06-22T11:58:00.000Z"),
            project: { number: "LEARN-1" }
          }
        ])
      }
    };
    const requeue = vi.fn(async () => undefined);

    const result = await recoverStaleJobs(prisma as never, requeue, {
      now,
      queuedStaleAfterMs: 30_000,
      hasQueueJob: async () => true
    });

    expect(requeue).not.toHaveBeenCalled();
    expect(result.recovered).toEqual([]);
  });

  it("cancels an orphaned deterministic learning job instead of replaying an unchanged scenario", async () => {
    const queuedJob = {
      id: "job-learning",
      projectId: "project-1",
      siteId: "site-1",
      emailAccountId: "email-1",
      attempt: 0,
      selectionReason: "scenario:scenario-1;learning_attempt:attempt-1",
      updatedAt: new Date("2026-06-22T11:58:00.000Z"),
      project: { number: "LEARN-1" }
    };
    const tx = {
      errorRecord: { create: vi.fn(async () => ({})) },
      job: { updateMany: vi.fn(async () => ({ count: 1 })) },
      project: { update: vi.fn(async () => ({})) },
      learningAttempt: { updateMany: vi.fn(async () => ({ count: 1 })) },
      siteScenario: { updateMany: vi.fn(async () => ({ count: 1 })) },
      emailAccount: { updateMany: vi.fn(async () => ({ count: 1 })) },
      resourceLease: { updateMany: vi.fn(async () => ({ count: 1 })) }
    };
    const prisma = {
      job: {
        findMany: vi.fn().mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([queuedJob])
      },
      $transaction: vi.fn(async (task: (client: typeof tx) => Promise<unknown>) => task(tx))
    };
    const requeue = vi.fn(async () => undefined);

    const result = await recoverStaleJobs(prisma as never, requeue, {
      now,
      queuedStaleAfterMs: 30_000,
      hasQueueJob: async () => false
    });

    expect(requeue).not.toHaveBeenCalled();
    expect(tx.job.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "job-learning", status: "queued", attempt: 0 }),
      data: expect.objectContaining({ status: "cancelled" })
    });
    expect(tx.learningAttempt.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: "attempt-1" }) }));
    expect(result.recovered).toContainEqual(expect.objectContaining({ jobId: "job-learning", nextStatus: "cancelled" }));
  });
});
