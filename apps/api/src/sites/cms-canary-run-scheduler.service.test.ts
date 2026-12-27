import { describe, expect, it, vi } from "vitest";
import { CmsCanaryRunSchedulerService } from "./cms-canary-run-scheduler.service";

describe("CmsCanaryRunSchedulerService", () => {
  it("is inert unless the superseded scheduler is explicitly enabled", async () => {
    const runAutomationCycle = vi.fn();
    const scheduler = new CmsCanaryRunSchedulerService(
      { get: vi.fn((_name: string, fallback: string) => fallback) } as never,
      { runAutomationCycle } as never
    );

    scheduler.onModuleInit();
    await Promise.resolve();

    expect(runAutomationCycle).not.toHaveBeenCalled();
    scheduler.onModuleDestroy();
  });

  it("does not overlap persistent reconciliation cycles", async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const runAutomationCycle = vi.fn(async () => { await blocked; return []; });
    const scheduler = new CmsCanaryRunSchedulerService(
      { get: vi.fn((_name: string, fallback: string) => fallback) } as never,
      { runAutomationCycle } as never
    );

    const first = scheduler.runCycle();
    const second = scheduler.runCycle();
    await Promise.resolve();
    expect(runAutomationCycle).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([first, second]);
  });
});
