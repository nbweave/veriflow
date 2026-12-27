import { describe, expect, it, vi } from "vitest";
import { ManagedCmsProbeSchedulerService } from "./managed-cms-probe-scheduler.service";

describe("ManagedCmsProbeSchedulerService", () => {
  it("is inert unless the superseded scheduler is explicitly enabled", async () => {
    const probeDue = vi.fn();
    const scheduler = new ManagedCmsProbeSchedulerService(
      { get: vi.fn((_name: string, fallback: string) => fallback) } as never,
      { probeDue } as never
    );

    scheduler.onModuleInit();
    await Promise.resolve();

    expect(probeDue).not.toHaveBeenCalled();
    scheduler.onModuleDestroy();
  });

  it("refreshes a bounded batch with bounded concurrency", async () => {
    const probeDue = vi.fn(async () => ({ selected: 2, succeeded: 2, failed: 0, results: [] }));
    const config = { get: vi.fn((_name: string, fallback: string) => fallback) };
    const scheduler = new ManagedCmsProbeSchedulerService(config as never, { probeDue } as never);

    await scheduler.runScheduledProbes();

    expect(probeDue).toHaveBeenCalledWith({ limit: 100, concurrency: 5 });
  });
});
