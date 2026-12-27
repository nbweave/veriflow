import { DiscoveryRunStatus } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { DiscoveryQueueService, processDiscoveryQueueJob } from "./discovery-queue.service";
import { discoveryRunJobId, lockDiscoveryRunLease } from "./discovery-run-lease";

function queueHarness(
  initialStatus: DiscoveryRunStatus = DiscoveryRunStatus.queued,
  options: { failCommit?: boolean } = {}
) {
  let status = initialStatus;
  const jobs = new Map<string, {
    name: string;
    getState: () => Promise<string>;
    remove: ReturnType<typeof vi.fn>;
    promote: ReturnType<typeof vi.fn>;
  }>();
  let committedTransactions = 0;
  const add = vi.fn(async (name: string, _data: unknown, options: { jobId: string }) => {
    const job = {
      name,
      getState: async () => "delayed",
      remove: vi.fn(async () => jobs.delete(options.jobId)),
      promote: vi.fn(async () => {
        if (committedTransactions < 1) throw new Error("promoted before commit");
      })
    };
    jobs.set(options.jobId, job);
    return job;
  });
  const queue = {
    getJob: vi.fn(async (id: string) => jobs.get(id)),
    add
  };
  const tx = {
    $executeRaw: vi.fn().mockResolvedValue(1),
    discoveryRun: {
      findUnique: vi.fn(async () => ({ id: "run-1", status })),
      updateMany: vi.fn(async ({ where, data }: { where: { status: DiscoveryRunStatus }; data: { status: DiscoveryRunStatus } }) => {
        if (where.status !== status) return { count: 0 };
        status = data.status;
        return { count: 1 };
      }),
      update: vi.fn(async ({ data }: { data: { status: DiscoveryRunStatus } }) => {
        status = data.status;
        return { id: "run-1", status };
      })
    }
  };
  let tail = Promise.resolve();
  const prisma = {
    $transaction: vi.fn(async (callback: (transaction: typeof tx) => Promise<unknown>) => {
      const previous = tail;
      let release!: () => void;
      tail = new Promise<void>((resolve) => { release = resolve; });
      await previous;
      const statusBeforeTransaction = status;
      try {
        const result = await callback(tx);
        if (options.failCommit) {
          status = statusBeforeTransaction;
          throw new Error("database commit failed");
        }
        committedTransactions += 1;
        return result;
      } catch (error) {
        status = statusBeforeTransaction;
        throw error;
      } finally {
        release();
      }
    })
  };
  const discovery = {
    getRun: vi.fn(async () => ({ id: "run-1", status })),
    validateAhrefsRequest: vi.fn(async (_runId: string, input: { limit?: number; forceRefresh?: boolean }) => input),
    cancelRun: vi.fn(async (runId: string) => prisma.$transaction(async (transaction) => {
      await lockDiscoveryRunLease(transaction, runId);
      return transaction.discoveryRun.update({ data: { status: DiscoveryRunStatus.cancelled } });
    }))
  };
  const service = Object.create(DiscoveryQueueService.prototype) as DiscoveryQueueService;
  Object.assign(service, { prisma, discovery, queue });
  return { service, add, jobs, tx, getStatus: () => status };
}

describe("discovery queue processor", () => {
  it("routes run, retry, restart, and Ahrefs jobs to the durable service operations", async () => {
    const discovery = {
      startRun: vi.fn().mockResolvedValue({ status: "completed" }),
      retryFailedRun: vi.fn().mockResolvedValue({ retried: 2 }),
      runQueuedAhrefs: vi.fn().mockResolvedValue({ status: "completed" })
    };

    await processDiscoveryQueueJob(discovery as never, "run", { runId: "run-1" });
    await processDiscoveryQueueJob(discovery as never, "retry", { runId: "run-2" });
    await processDiscoveryQueueJob(discovery as never, "retry", { runId: "run-3", restartFailedRun: true });
    await processDiscoveryQueueJob(discovery as never, "ahrefs", { runId: "run-4", ahrefs: { limit: 5 } });

    expect(discovery.startRun).toHaveBeenNthCalledWith(1, "run-1");
    expect(discovery.startRun).toHaveBeenNthCalledWith(2, "run-3");
    expect(discovery.retryFailedRun).toHaveBeenCalledWith("run-2");
    expect(discovery.runQueuedAhrefs).toHaveBeenCalledWith("run-4", { limit: 5 });
  });

  it("rejects unknown queue job names", async () => {
    const discovery = {
      startRun: vi.fn(),
      retryFailedRun: vi.fn(),
      runQueuedAhrefs: vi.fn()
    };

    await expect(processDiscoveryQueueJob(discovery as never, "unknown", { runId: "run-1" })).rejects.toThrow("Unsupported discovery queue job");
  });

  it("uses one run lease and one job id across concurrent run/retry/Ahrefs enqueue calls", async () => {
    const harness = queueHarness();

    const [run, retry, ahrefs] = await Promise.all([
      harness.service.enqueueRun("run-1"),
      harness.service.enqueueRetry("run-1"),
      harness.service.enqueueAhrefs("run-1", { limit: 1 })
    ]);

    expect(harness.add).toHaveBeenCalledTimes(1);
    expect(harness.add.mock.calls[0]?.[2]).toMatchObject({ jobId: discoveryRunJobId("run-1") });
    expect([run, retry, ahrefs].filter((result) => result.queue.alreadyQueued)).toHaveLength(2);
    expect(harness.tx.$executeRaw).toHaveBeenCalledTimes(3);
  });

  it("never queues a run after cancellation has won the lease", async () => {
    const harness = queueHarness(DiscoveryRunStatus.cancelled);

    await expect(harness.service.enqueueRun("run-1")).rejects.toThrow("Cancelled discovery run cannot be queued");

    expect(harness.add).not.toHaveBeenCalled();
    expect(harness.getStatus()).toBe(DiscoveryRunStatus.cancelled);
  });

  it("cancellation after enqueue removes the unified waiting job and remains terminal", async () => {
    const harness = queueHarness();
    await harness.service.enqueueAhrefs("run-1", { limit: 1 });
    const job = harness.jobs.get(discoveryRunJobId("run-1"));

    await harness.service.cancelRun("run-1");

    expect(harness.getStatus()).toBe(DiscoveryRunStatus.cancelled);
    expect(job?.remove).toHaveBeenCalledTimes(1);
    expect(harness.jobs.has(discoveryRunJobId("run-1"))).toBe(false);
  });

  it("sets BullMQ attempts to one for Ahrefs so job retries cannot multiply POST attempts", async () => {
    const harness = queueHarness();

    await harness.service.enqueueAhrefs("run-1", { limit: 1 });

    expect(harness.add.mock.calls[0]?.[2]).toMatchObject({ attempts: 1 });
  });

  it("honors a waiting legacy action job during a rolling deployment", async () => {
    const harness = queueHarness();
    harness.jobs.set("discovery-ahrefs-run-1", {
      name: "ahrefs",
      getState: async () => "waiting",
      remove: vi.fn(),
      promote: vi.fn()
    });

    const result = await harness.service.enqueueRun("run-1");

    expect(harness.add).not.toHaveBeenCalled();
    expect(result.queue).toEqual({
      enqueued: true,
      jobId: "discovery-ahrefs-run-1",
      action: "ahrefs",
      alreadyQueued: true
    });
  });

  it("keeps a new run in draft when BullMQ does not accept the job", async () => {
    const harness = queueHarness(DiscoveryRunStatus.draft);
    harness.add.mockRejectedValueOnce(new Error("redis unavailable"));

    await expect(harness.service.enqueueRun("run-1")).rejects.toThrow("run was not queued");

    expect(harness.getStatus()).toBe(DiscoveryRunStatus.draft);
    expect(harness.jobs.size).toBe(0);
  });

  it("holds a new job behind a deterministic delay until the database transaction commits", async () => {
    const harness = queueHarness(DiscoveryRunStatus.draft);

    await harness.service.enqueueRun("run-1");

    expect(harness.add.mock.calls[0]?.[2]).toMatchObject({ delay: 300_000 });
    expect(harness.jobs.get(discoveryRunJobId("run-1"))?.promote).toHaveBeenCalledTimes(1);
  });

  it("removes the delayed job when the database commit rolls back", async () => {
    const harness = queueHarness(DiscoveryRunStatus.draft, { failCommit: true });

    await expect(harness.service.enqueueRun("run-1")).rejects.toThrow("run was not queued");

    expect(harness.getStatus()).toBe(DiscoveryRunStatus.draft);
    expect(harness.jobs.size).toBe(0);
  });

  it("refuses to restart terminal run history in place", async () => {
    const harness = queueHarness(DiscoveryRunStatus.completed);

    await expect(harness.service.enqueueRun("run-1")).rejects.toThrow("repeat endpoint");

    expect(harness.add).not.toHaveBeenCalled();
    expect(harness.getStatus()).toBe(DiscoveryRunStatus.completed);
  });
});
