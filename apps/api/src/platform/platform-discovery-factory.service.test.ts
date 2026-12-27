import { describe, expect, it, vi } from "vitest";
import { PlatformDiscoveryFactoryService } from "./platform-discovery-factory.service";

describe("PlatformDiscoveryFactoryService", () => {
  it("builds a deterministic DB-only queue without creating execution side effects", async () => {
    const prisma = {
      site: {
        findMany: vi.fn(async () => [
          { id: "site-a", domain: "alpha.test", status: "candidate", browserObservations: [], anonymousEnrichments: [], adapterDrafts: [], platformAccounts: [] },
          { id: "site-b", domain: "beta.test", status: "candidate", browserObservations: [{ id: "observation-1" }], anonymousEnrichments: [], adapterDrafts: [{ estimatedCostUsd: "0.010000" }], platformAccounts: [] }
        ])
      },
      adapterPlatformBinding: {
        findMany: vi.fn(async () => [
          { domain: "beta.test", confidence: 1, adapterVersion: { id: "version-1", contract: { entrypoints: { login: "https://beta.test/login" }, capabilities: [] } } }
        ])
      }
    };
    const service = new PlatformDiscoveryFactoryService(prisma as never);

    const result = await service.dashboard(10);

    expect(result).toMatchObject({
      status: "DB_ONLY_DISCOVERY_FACTORY",
      candidates: 2,
      sideEffects: { browser: 0, http: 0, openai: 0, sandbox: 0, queueJobs: 0, writes: 0 }
    });
    expect(result.queue[0]).toMatchObject({ domain: "alpha.test", pipelineStage: "LOGIN_DISCOVERY", recommendedDiscovery: "LOGIN_FORM" });
    expect(result.queue.find((item) => item.domain === "beta.test")).toMatchObject({ coverage: { LOGIN_FORM: 70 }, priorDiscoveryCostUsd: 0.01 });
    expect(prisma).not.toHaveProperty("job");
  });

  it("keeps the scheduler deterministic for the same input", async () => {
    const prisma = {
      site: { findMany: vi.fn(async () => [
        { id: "site-z", domain: "zeta.test", status: "candidate", browserObservations: [], anonymousEnrichments: [], adapterDrafts: [], platformAccounts: [] },
        { id: "site-a", domain: "alpha.test", status: "candidate", browserObservations: [], anonymousEnrichments: [], adapterDrafts: [], platformAccounts: [] }
      ]) },
      adapterPlatformBinding: { findMany: vi.fn(async () => []) }
    };
    const service = new PlatformDiscoveryFactoryService(prisma as never);
    const first = await service.dashboard(10);
    const second = await service.dashboard(10);
    expect(first.queue.map((item) => item.domain)).toEqual(second.queue.map((item) => item.domain));
    expect(first.queue.map((item) => item.domain)).toEqual(["alpha.test", "zeta.test"]);
  });
});
