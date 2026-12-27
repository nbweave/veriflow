import { describe, expect, it, vi } from "vitest";
import { PlatformCanaryService } from "./platform-canary.service";

const config = (values: Record<string, string>) => ({ get: (key: string, fallback?: string) => values[key] ?? fallback });
const flags = { enabled: () => true };

describe("PlatformCanaryService", () => {
  it("does not construct a BullMQ queue while execution is disabled at bootstrap", async () => {
    const service = new PlatformCanaryService(config({ REDIS_URL: "redis://127.0.0.1:6379" }) as never, {} as never, { enabled: () => false } as never, {} as never, {} as never);
    await service.onModuleInit();
    expect((service as any).queue).toBeUndefined();
    await service.onModuleDestroy();
  });

  it("creates one idempotent run and only queues the fingerprint stage", async () => {
    const createRun = vi.fn(async () => ({ id: "run-1", siteId: "site-1", version: 0, status: "DISCOVERED" }));
    const service = new PlatformCanaryService(config({ REDIS_URL: "redis://127.0.0.1:6379", PLATFORM_CANARY_SITE_IDS: "site-1", PLATFORM_CANARY_FIXTURE_URL: "http://127.0.0.1:4010" }) as never, {
      site: { findUnique: vi.fn(async () => ({ id: "site-1", domain: "127.0.0.1" })) }, adapter: { findFirst: vi.fn(async () => ({ id: "adapter-1" })) }, adapterVersion: { upsert: vi.fn(async () => ({ id: "version-1" })) }, adapterPlatformBinding: { upsert: vi.fn(async () => ({})) }
    } as never, flags as never, { createRun } as never, {} as never);
    const add = vi.spyOn((service as any).queueForExecution(), "add").mockResolvedValue({} as never);
    await expect(service.create({ siteIds: ["site-1"] })).resolves.toMatchObject({ runId: "run-1" });
    expect(createRun).toHaveBeenCalledOnce(); expect(add).toHaveBeenCalledWith("platform.fingerprint", expect.objectContaining({ runId: "run-1", expectedRunVersion: 0 }), expect.any(Object));
    await service.onModuleDestroy();
  });

  it("blocks a zero budget before a browser is opened", async () => {
    const recordFailure = vi.fn(); const service = Object.create(PlatformCanaryService.prototype) as PlatformCanaryService;
    (service as any).runs = { recordFailure };
    await (service as any).budgetExceeded({ id: "run-1", version: 4 }, "registration");
    expect(recordFailure).toHaveBeenCalledWith(expect.objectContaining({ code: "budget_exceeded" }));
  });
});
