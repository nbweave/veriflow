import { DiscoveryRunStatus } from "@prisma/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PublicRegistrationDiscoverySchedulerService,
  publicRegistrationDiscoverySerpPage
} from "./public-registration-discovery-scheduler.service";
import { PUBLIC_REGISTRATION_DISCOVERY_QUERY_GROUPS } from "./public-registration-discovery";
import { DiscoveryQueueService } from "./discovery-queue.service";
import { discoveryRunJobId } from "./discovery-run-lease";

describe("PublicRegistrationDiscoverySchedulerService", () => {
  afterEach(() => vi.useRealTimers());

  it("does not let the retired discovery scheduler flag start shadow work", async () => {
    const prisma = { site: { count: vi.fn() } };
    const scheduler = new PublicRegistrationDiscoverySchedulerService(
      prisma as never,
      { createRun: vi.fn() } as never,
      { enqueueRun: vi.fn() } as never,
      { get: vi.fn((key: string) => key === "PUBLIC_REGISTRATION_DISCOVERY_ENABLED" ? "true" : undefined) } as never
    );
    await scheduler.tick();
    expect(prisma.site.count).not.toHaveBeenCalled();
  });

  it("requeues an interrupted automatic discovery run when BullMQ no longer has a live job", async () => {
    const prisma = {
      site: { count: vi.fn().mockResolvedValue(17) },
      discoveryRun: {
        findFirst: vi.fn().mockResolvedValue({ id: "run-1", status: DiscoveryRunStatus.running }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 })
      }
    };
    const discovery = { createRun: vi.fn() };
    const queue = {
      getRunJobState: vi.fn().mockResolvedValue("failed"),
      enqueueRun: vi.fn().mockResolvedValue(undefined)
    };
    const config = {
      get: vi.fn((key: string) => {
        if (key === "VNEXT_SHADOW_ENABLED") return "true";
        if (key === "PUBLIC_REGISTRATION_DISCOVERY_TARGET") return "500";
        return undefined;
      })
    };
    const scheduler = new PublicRegistrationDiscoverySchedulerService(
      prisma as never,
      discovery as never,
      queue as never,
      config as never
    );

    await scheduler.tick();

    expect(prisma.site.count).toHaveBeenCalledWith({
      where: expect.objectContaining({ publicLinkVerifiedAt: { not: null } })
    });
    expect(prisma.discoveryRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "run-1", status: DiscoveryRunStatus.running },
      data: expect.objectContaining({ status: DiscoveryRunStatus.draft, startedAt: null, completedAt: null })
    }));
    expect(queue.enqueueRun).toHaveBeenCalledWith("run-1");
    expect(discovery.createRun).not.toHaveBeenCalled();
  });

  it("rechecks an active job found by the initial tick and requeues it only after BullMQ marks it failed", async () => {
    vi.useFakeTimers();
    const prisma = {
      site: { count: vi.fn().mockResolvedValue(17) },
      discoveryRun: {
        findFirst: vi.fn().mockResolvedValue({ id: "run-1", status: DiscoveryRunStatus.running }),
        updateMany: vi.fn().mockResolvedValue({ count: 1 })
      }
    };
    const queue = {
      getRunJobState: vi.fn().mockResolvedValueOnce("active").mockResolvedValueOnce("failed"),
      enqueueRun: vi.fn().mockResolvedValue(undefined)
    };
    const config = { get: vi.fn((key: string) => key === "VNEXT_SHADOW_ENABLED" ? "true" : undefined) };
    const scheduler = new PublicRegistrationDiscoverySchedulerService(
      prisma as never,
      { createRun: vi.fn() } as never,
      queue as never,
      config as never
    );

    scheduler.onModuleInit();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(prisma.discoveryRun.updateMany).not.toHaveBeenCalled();
    expect(queue.enqueueRun).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(30_000);

    expect(queue.getRunJobState).toHaveBeenCalledTimes(2);
    expect(prisma.discoveryRun.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "run-1", status: DiscoveryRunStatus.running },
      data: expect.objectContaining({ status: DiscoveryRunStatus.draft, startedAt: null, completedAt: null })
    }));
    expect(queue.enqueueRun).toHaveBeenCalledTimes(1);
    expect(queue.enqueueRun).toHaveBeenCalledWith("run-1");
    scheduler.onModuleDestroy();
  });

  it("recovers running through draft so the real queue start guard accepts the same run id", async () => {
    let status: DiscoveryRunStatus = DiscoveryRunStatus.running;
    const transitions: DiscoveryRunStatus[] = [status];
    const updateMany = vi.fn(async ({ where, data }: {
      where: { id: string; status: DiscoveryRunStatus };
      data: { status: DiscoveryRunStatus };
    }) => {
      if (where.status !== status) return { count: 0 };
      status = data.status;
      transitions.push(status);
      return { count: 1 };
    });
    const tx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      discoveryRun: {
        findUnique: vi.fn(async () => ({ id: "run-1", status })),
        updateMany
      }
    };
    const prisma = {
      site: { count: vi.fn().mockResolvedValue(17) },
      discoveryRun: {
        findFirst: vi.fn(async () => ({ id: "run-1", status })),
        updateMany
      },
      $transaction: vi.fn((callback: (transaction: typeof tx) => Promise<unknown>) => callback(tx))
    };
    const jobs = new Map<string, {
      name: string;
      getState: () => Promise<string>;
      remove: ReturnType<typeof vi.fn>;
      promote: ReturnType<typeof vi.fn>;
    }>();
    jobs.set(discoveryRunJobId("run-1"), {
      name: "run",
      getState: async () => "failed",
      remove: vi.fn(async () => jobs.delete(discoveryRunJobId("run-1"))),
      promote: vi.fn()
    });
    const add = vi.fn(async (name: string, _data: unknown, options: { jobId: string }) => {
      const job = {
        name,
        getState: async () => "delayed",
        remove: vi.fn(async () => jobs.delete(options.jobId)),
        promote: vi.fn().mockResolvedValue(undefined)
      };
      jobs.set(options.jobId, job);
      return job;
    });
    const discovery = {
      createRun: vi.fn(),
      getRun: vi.fn(async () => ({ id: "run-1", status }))
    };
    const queue = Object.create(DiscoveryQueueService.prototype) as DiscoveryQueueService;
    Object.assign(queue, {
      prisma,
      discovery,
      queue: { getJob: vi.fn(async (id: string) => jobs.get(id)), add }
    });
    const config = {
      get: vi.fn((key: string) => key === "VNEXT_SHADOW_ENABLED" ? "true" : undefined)
    };
    const scheduler = new PublicRegistrationDiscoverySchedulerService(
      prisma as never,
      discovery as never,
      queue,
      config as never
    );

    await scheduler.tick();

    expect(transitions).toEqual([
      DiscoveryRunStatus.running,
      DiscoveryRunStatus.draft,
      DiscoveryRunStatus.queued
    ]);
    expect(add).toHaveBeenCalledTimes(1);
    expect(discovery.getRun).toHaveBeenCalledWith("run-1");
  });

  it("leaves a genuinely active job alone and stops startup recovery after two checks", async () => {
    vi.useFakeTimers();
    const prisma = {
      site: { count: vi.fn().mockResolvedValue(17) },
      discoveryRun: {
        findFirst: vi.fn().mockResolvedValue({ id: "run-1", status: DiscoveryRunStatus.running }),
        updateMany: vi.fn()
      }
    };
    const queue = {
      getRunJobState: vi.fn().mockResolvedValue("active"),
      enqueueRun: vi.fn()
    };
    const config = { get: vi.fn((key: string) => key === "VNEXT_SHADOW_ENABLED" ? "true" : undefined) };
    const scheduler = new PublicRegistrationDiscoverySchedulerService(
      prisma as never,
      { createRun: vi.fn() } as never,
      queue as never,
      config as never
    );

    scheduler.onModuleInit();
    await vi.advanceTimersByTimeAsync(100_000);

    expect(queue.getRunJobState).toHaveBeenCalledTimes(3);
    expect(prisma.discoveryRun.updateMany).not.toHaveBeenCalled();
    expect(queue.enqueueRun).not.toHaveBeenCalled();
    scheduler.onModuleDestroy();
  });

  it("clears a pending startup active-job recheck when the scheduler stops", async () => {
    vi.useFakeTimers();
    const prisma = {
      site: { count: vi.fn().mockResolvedValue(17) },
      discoveryRun: {
        findFirst: vi.fn().mockResolvedValue({ id: "run-1", status: DiscoveryRunStatus.running }),
        updateMany: vi.fn()
      }
    };
    const queue = {
      getRunJobState: vi.fn().mockResolvedValue("active"),
      enqueueRun: vi.fn()
    };
    const config = { get: vi.fn((key: string) => key === "VNEXT_SHADOW_ENABLED" ? "true" : undefined) };
    const scheduler = new PublicRegistrationDiscoverySchedulerService(
      prisma as never,
      { createRun: vi.fn() } as never,
      queue as never,
      config as never
    );

    scheduler.onModuleInit();
    await vi.advanceTimersByTimeAsync(10_000);
    scheduler.onModuleDestroy();
    await vi.advanceTimersByTimeAsync(90_000);

    expect(queue.getRunJobState).toHaveBeenCalledTimes(1);
    expect(queue.enqueueRun).not.toHaveBeenCalled();
  });

  it("starts every fresh query group at page 1, then cycles a bounded page window", () => {
    const groups = PUBLIC_REGISTRATION_DISCOVERY_QUERY_GROUPS.length;
    expect(Array.from({ length: groups }, (_, runIndex) => publicRegistrationDiscoverySerpPage(runIndex, 3))).toEqual(
      Array(groups).fill(1)
    );
    expect([0, groups, groups * 2, groups * 3, groups * 4].map((runIndex) => publicRegistrationDiscoverySerpPage(runIndex, 3))).toEqual([1, 2, 3, 1, 2]);
    expect(publicRegistrationDiscoverySerpPage(1_000_000, 2)).toBe(1);
  });

  it("uses the configured bounded cyclical SERP page in new runs", async () => {
    const runIndex = PUBLIC_REGISTRATION_DISCOVERY_QUERY_GROUPS.length * 3;
    const prisma = {
      site: { count: vi.fn().mockResolvedValue(17) },
      discoveryRun: {
        findFirst: vi.fn().mockResolvedValue(null),
        count: vi.fn().mockResolvedValue(runIndex)
      }
    };
    const discovery = { createRun: vi.fn().mockResolvedValue({ id: "run-new" }) };
    const queue = { enqueueRun: vi.fn().mockResolvedValue(undefined) };
    const config = {
      get: vi.fn((key: string) => ({
        VNEXT_SHADOW_ENABLED: "true",
        PUBLIC_REGISTRATION_DISCOVERY_TARGET: "500",
        PUBLIC_REGISTRATION_DISCOVERY_SERP_MAX_PAGE: "3",
        PUBLIC_REGISTRATION_AUTORUN_TARGET_URL: "https://target.example/"
      }[key]))
    };
    const scheduler = new PublicRegistrationDiscoverySchedulerService(prisma as never, discovery as never, queue as never, config as never);

    await scheduler.tick();

    expect(discovery.createRun).toHaveBeenCalledWith(expect.objectContaining({
      name: expect.stringContaining(`#${runIndex + 1}`),
      filters: expect.objectContaining({
        discoveryCycle: { queryGroup: 0, serpPage: 1, serpMaxPage: 3 }
      }),
      limits: expect.objectContaining({ serpPage: 1, serpResultsPerQuery: 100 })
    }));
    expect(queue.enqueueRun).toHaveBeenCalledWith("run-new");
  });
});
