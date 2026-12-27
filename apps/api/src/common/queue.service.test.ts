import { describe, expect, it, vi } from "vitest";
import { Job } from "bullmq";
import { adapterFactoryWorkJobId, placementConveyorJobId, QueueService, sprint500PlacementScanStats, sprint500ScanStats } from "./queue.service";

describe("QueueService.addPlacementConveyorJob", () => {
  it("reports every canonical execution queue in readiness snapshots", async () => {
    const service = Object.create(QueueService.prototype) as QueueService;
    const queue = (active: number) => ({ getJobCounts: vi.fn(async () => ({ waiting: 0, delayed: 0, prioritized: 0, active, failed: 0 })) });
    Object.defineProperties(service, {
      sprint500BatchQueue: { value: queue(2) },
      placementConveyorQueue: { value: queue(3) },
      fulfillmentWorkQueue: { value: queue(4) },
      adapterFactoryWorkQueue: { value: queue(5) },
    });

    await expect(service.getCanonicalQueueSnapshot()).resolves.toEqual({
      "sprint500-batches": expect.objectContaining({ active: 2 }),
      "placement-conveyors": expect.objectContaining({ active: 3 }),
      "placement-fulfillments": expect.objectContaining({ active: 4 }),
      "adapter-factory-work": expect.objectContaining({ active: 5 }),
    });
  });

  it("derives dashboard admission from canonical placement queues only", async () => {
    const service = Object.create(QueueService.prototype) as QueueService;
    const queue = (counts: Record<string, number>) => ({ getJobCounts: vi.fn(async () => counts) });
    const resolveQueueAdmission = vi.fn((input: { waitingJobs: number }) => ({ accepted: input.waitingJobs < 10, reasons: [] }));
    Object.defineProperties(service, {
      scaling: { value: { getPolicy: vi.fn(() => ({ maxQueueDepth: 10 })), resolveQueueAdmission } },
      sprint500BatchQueue: { value: queue({ waiting: 99, delayed: 0, prioritized: 0, active: 0, failed: 0 }) },
      placementConveyorQueue: { value: queue({ waiting: 2, delayed: 1, prioritized: 0, active: 1, failed: 0 }) },
      fulfillmentWorkQueue: { value: queue({ waiting: 3, delayed: 0, prioritized: 1, active: 2, failed: 0 }) },
      adapterFactoryWorkQueue: { value: queue({ waiting: 5, delayed: 0, prioritized: 0, active: 1, failed: 0 }) },
    });

    await expect(service.getCanonicalQueueHealth()).resolves.toMatchObject({
      snapshot: { waitingJobs: 7, activeJobs: 3 },
      admission: { accepted: true },
    });
    expect(resolveQueueAdmission).toHaveBeenCalledWith({ waitingJobs: 7, activeJobs: 3, plannedJobs: 0 });
  });

  it("passes the generated id through the installed BullMQ Job.addJob validator", async () => {
    const jobId = placementConveyorJobId("0b679bc3-9130-4ee8-ae0b-5284bb2f5bd6");
    const queue = { toKey: (key: string) => `bull:test:${key}`, qualifiedName: "bull:test", opts: {}, keys: {} };
    const addThroughBullMq = async (id: string) => {
      const job = new Job(queue as never, "placement-conveyor", {}, { jobId: id }, id);
      Object.defineProperty(job, "scripts", { value: { addJob: vi.fn(async () => id) } });
      return job.addJob({} as never);
    };

    await expect(addThroughBullMq("placement-conveyor:legacy-attempt")).rejects.toThrow("Custom Id cannot contain :");
    await expect(addThroughBullMq(jobId)).resolves.toBe(jobId);
    expect(jobId).toBe("placement-conveyor-0b679bc3-9130-4ee8-ae0b-5284bb2f5bd6");
  });

  it("replaces a terminal delivery and keeps bounded retry/idempotency options", async () => {
    const remove = vi.fn(async () => undefined);
    const queue = {
      getJob: vi.fn(async () => ({ getState: vi.fn(async () => "failed"), remove })),
      add: vi.fn(async (_name, _data, options) => ({ id: options.jobId }))
    };
    const service = Object.create(QueueService.prototype) as QueueService;
    Object.defineProperties(service, {
      sprint500BatchQueue: { value: { getJob: vi.fn(async () => null) } },
      placementConveyorQueue: { value: queue },
    });

    await expect(service.addPlacementConveyorJob("cohort-1", "attempt-1"))
      .resolves.toEqual({ id: "placement-conveyor-attempt-1" });

    expect(remove).toHaveBeenCalledOnce();
    expect(queue.add).toHaveBeenCalledWith(
      "placement-conveyor",
      {
        conveyorId: "cohort-1",
        attemptId: "attempt-1"
      },
      {
        jobId: "placement-conveyor-attempt-1",
        attempts: 3,
        backoff: { type: "exponential", delay: 240_000 },
        removeOnComplete: true,
        removeOnFail: false
      }
    );
  });

  it("keeps duplicate enqueue of one attempt on the same BullMQ identity", async () => {
    const jobs = new Map<string, { id: string; getState: () => Promise<string> }>();
    const queue = {
      getJob: vi.fn(async (id: string) => jobs.get(id) ?? null),
      add: vi.fn(async (_name, _data, options: { jobId: string }) => {
        const existing = jobs.get(options.jobId);
        if (existing) return existing;
        const job = { id: options.jobId, getState: async () => "waiting" };
        jobs.set(options.jobId, job);
        return job;
      })
    };
    const service = Object.create(QueueService.prototype) as QueueService;
    Object.defineProperties(service, {
      sprint500BatchQueue: { value: { getJob: vi.fn(async () => null) } },
      placementConveyorQueue: { value: queue },
    });

    const first = await service.addPlacementConveyorJob("cohort-1", "attempt-1");
    const second = await service.addPlacementConveyorJob("cohort-1", "attempt-1");

    expect(first.id).toBe("placement-conveyor-attempt-1");
    expect(second.id).toBe(first.id);
    expect(jobs).toHaveLength(1);
  });

  it("reuses a nonterminal legacy Sprint500 delivery during the queue cutover", async () => {
    const legacy = { id: "placement-conveyor-attempt-1", getState: vi.fn(async () => "waiting") };
    const dedicated = { getJob: vi.fn(), add: vi.fn() };
    const service = Object.create(QueueService.prototype) as QueueService;
    Object.defineProperties(service, {
      sprint500BatchQueue: { value: { getJob: vi.fn(async () => legacy) } },
      placementConveyorQueue: { value: dedicated },
    });

    await expect(service.addPlacementConveyorJob("cohort-1", "attempt-1")).resolves.toBe(legacy);
    expect(dedicated.getJob).not.toHaveBeenCalled();
    expect(dedicated.add).not.toHaveBeenCalled();
  });
});

describe("QueueService.addAdapterFactoryWorkJob", () => {
  it("uses one bounded delivery identity and never retries more than once", async () => {
    const queue = { getJob: vi.fn(async () => null), add: vi.fn(async (_name, _data, options) => ({ id: options.jobId })) };
    const service = Object.create(QueueService.prototype) as QueueService;
    Object.defineProperty(service, "adapterFactoryWorkQueue", { value: queue });
    await expect(service.addAdapterFactoryWorkJob("batch-1")).resolves.toEqual({ id: "adapter-factory-batch-1" });
    expect(adapterFactoryWorkJobId("batch-1")).toBe("adapter-factory-batch-1");
    expect(queue.add).toHaveBeenCalledWith("adapter-factory-http-batch", { batchId: "batch-1" }, expect.objectContaining({ attempts: 2, removeOnFail: false }));
  });

  it("reports the durable delivery state without creating another job", async () => {
    const existing = { getState: vi.fn(async () => "waiting") };
    const queue = { getJob: vi.fn(async () => existing) };
    const service = Object.create(QueueService.prototype) as QueueService;
    Object.defineProperty(service, "adapterFactoryWorkQueue", { value: queue });

    await expect(service.adapterFactoryWorkJobState("batch-1")).resolves.toBe("waiting");
    expect(queue.getJob).toHaveBeenCalledWith("adapter-factory-batch-1");
  });
});

describe("QueueService legacy placement cutover", () => {
  it("permanently rejects legacy placement jobs regardless of stale runtime flags", async () => {
    const service = Object.create(QueueService.prototype) as QueueService;

    await expect(service.addPlacementJob("job-1")).rejects.toMatchObject({
      response: expect.objectContaining({ code: "LEGACY_PLACEMENT_EXECUTION_RETIRED" }),
    });
    await expect(service.assertCanAcceptPlacementJobs(1)).rejects.toMatchObject({
      response: expect.objectContaining({ code: "LEGACY_PLACEMENT_EXECUTION_RETIRED" }),
    });
    expect("placementQueue" in service).toBe(false);
    expect(service.legacyPlacementQueueEnabled()).toBe(false);
  });
});

describe("sprint500ScanStats", () => {
  it("keeps the requested batch total when a worker processes fewer candidates", () => {
    expect(sprint500ScanStats({
      total: 19,
      processed: 19,
      detected: 2,
      deferred: 17,
      directAttempts: 19,
      proxyFallbackAttempts: 2,
      proxyFallbackSkipped: 1,
      directRouteAttempts: 100,
      proxyRouteAttempts: 4
    }, 20)).toMatchObject({
      total: 20,
      processed: 19,
      detected: 2,
      deferred: 17,
      directAttempts: 19,
      proxyFallbackAttempts: 2,
      proxyFallbackSkipped: 1,
      directRouteAttempts: 100,
      proxyRouteAttempts: 4
    });
  });
});

describe("sprint500PlacementScanStats", () => {
  it("normalizes placement opportunity progress without trusting the worker total", () => {
    expect(sprint500PlacementScanStats({
      total: 9,
      processed: 8,
      opportunitiesFound: 4,
      withCaptcha: 1,
      readyDirect: 2,
      accountRequired: 1,
      candidateFound: 1,
      noSurface: 3,
      retryableFailed: 1,
      directRouteAttempts: 55,
      proxyFallbackAttempts: 2,
      byPlacementType: { direct_submission: 2, profile_url: 1 }
    }, 10)).toMatchObject({
      total: 10,
      processed: 8,
      opportunitiesFound: 4,
      withCaptcha: 1,
      readyDirect: 2,
      accountRequired: 1,
      candidateFound: 1,
      noSurface: 3,
      retryableFailed: 1,
      directRouteAttempts: 55,
      proxyFallbackAttempts: 2,
      byPlacementType: { direct_submission: 2, profile_url: 1 }
    });
  });
});
