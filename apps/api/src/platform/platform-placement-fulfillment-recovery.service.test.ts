import { Logger } from "@nestjs/common";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlatformPlacementFulfillmentRecoveryService } from "./platform-placement-fulfillment-recovery.service";

describe("PlatformPlacementFulfillmentRecoveryService", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-19T12:00:00.000Z"));
    vi.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("skips overlapping ticks and records the latest successful recovery", async () => {
    let finishFirst!: (count: number) => void;
    const recover = vi.fn()
      .mockImplementationOnce(() => new Promise<number>((resolve) => { finishFirst = resolve; }))
      .mockResolvedValueOnce(0);
    const recoverDeliveries = vi.fn(async () => 1);
    const recoverStoppedNeverStartedAttempts = vi.fn(async () => 4);
    const expireStale = vi.fn(async () => 3);
    const service = new PlatformPlacementFulfillmentRecoveryService({ recover } as never, { recoverDeliveries, recoverStoppedNeverStartedAttempts } as never, { expireStale } as never);

    service.onModuleInit();
    expect(service.snapshot()).toMatchObject({ running: true, lastStartedAt: "2026-08-19T12:00:00.000Z" });
    vi.advanceTimersByTime(30_000);
    expect(recover).toHaveBeenCalledOnce();

    finishFirst(2);
    await flushPromises();
    expect(service.snapshot()).toMatchObject({ running: false, consecutiveFailures: 0, lastRecoveredCount: 10, lastSuccessAt: "2026-08-19T12:00:30.000Z" });
    expect(recoverDeliveries).toHaveBeenCalledOnce();
    expect(recoverStoppedNeverStartedAttempts).toHaveBeenCalledOnce();
    expect(expireStale).toHaveBeenCalledOnce();

    vi.advanceTimersByTime(15_000);
    await flushPromises();
    expect(recover).toHaveBeenCalledTimes(2);
    service.onModuleDestroy();
  });

  it("counts consecutive failures without exposing raw error details, then recovers", async () => {
    const recover = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error("postgresql://secret"), { code: "P1001" }))
      .mockRejectedValueOnce(new Error("credential=secret"))
      .mockRejectedValueOnce(new Error("still secret"))
      .mockResolvedValueOnce(7);
    const service = new PlatformPlacementFulfillmentRecoveryService({ recover } as never, {
      recoverDeliveries: vi.fn(async () => 0),
      recoverStoppedNeverStartedAttempts: vi.fn(async () => 0),
    } as never, { expireStale: vi.fn(async () => 0) } as never);

    service.onModuleInit();
    await flushPromises();
    expect(service.snapshot()).toMatchObject({ consecutiveFailures: 1, lastFailureCode: "P1001" });

    vi.advanceTimersByTime(15_000);
    await flushPromises();
    vi.advanceTimersByTime(15_000);
    await flushPromises();
    expect(service.snapshot()).toMatchObject({ consecutiveFailures: 3, lastFailureCode: "RECOVERY_FAILED", lastRecoveredCount: 0 });
    expect(JSON.stringify(service.snapshot())).not.toContain("secret");

    vi.advanceTimersByTime(15_000);
    await flushPromises();
    expect(service.snapshot()).toMatchObject({ consecutiveFailures: 0, lastRecoveredCount: 7, lastFailureCode: "RECOVERY_FAILED" });
    service.onModuleDestroy();
  });
});

async function flushPromises() {
  await Promise.resolve();
  await Promise.resolve();
}
