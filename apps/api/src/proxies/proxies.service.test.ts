import { BadRequestException, ConflictException } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import {
  buildHttpProxyConnectRequest,
  isPlacementProxyAvailable,
  parseHttpProxyConnectResponse,
  ProxiesService
} from "./proxies.service";

describe("ProxiesService safe pool management", () => {
  it("returns an endpoint allowlist with a boolean credential indicator", async () => {
    const secretRef = "CANARY_PROXY_SECRET_REF";
    const prisma = { proxyEndpoint: { findMany: vi.fn(async () => [endpointRow({ secretRef })]) } };
    const result = await createService({ prisma }).list();
    const serialized = JSON.stringify(result);

    expect(result[0]).toMatchObject({ credentialsConfigured: true, placementAvailable: true, poolId: "pool-1" });
    expect(result[0]).not.toHaveProperty("secretRef");
    expect(serialized).not.toContain(secretRef);
  });

  it("reports total, active, and genuinely placement-available pool endpoints", async () => {
    const prisma = {
      proxyPool: {
        findMany: vi.fn(async () => [poolRow({
          allowedUse: "legacy; placement",
          endpoints: [
            { status: "active", allowedUse: "automation,preflight,placement" },
            { status: "active", allowedUse: "preflight" },
            { status: "failed", allowedUse: "placement" }
          ]
        })])
      }
    };

    await expect(createService({ prisma }).listPools()).resolves.toMatchObject([{
      endpointCount: 3,
      activeEndpointCount: 2,
      placementAvailableEndpointCount: 1
    }]);
  });

  it("normalizes free pools and returns numeric tariff fields", async () => {
    const create = vi.fn(async ({ data }: any) => poolRow(data));
    const service = createService({ prisma: { proxyPool: { create } } });

    await expect(service.createPool({ name: "Free", costModel: "free" }, "admin-1")).resolves.toMatchObject({
      costModel: "free",
      perUseCostUsd: 0,
      perUseSafeMaximumUsd: 0,
    });
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({
      perUseCostUsd: expect.objectContaining({}),
      perUseSafeMaximumUsd: expect.objectContaining({}),
    }) }));
  });

  it("stores a complete paid per-use tariff and rejects an incomplete one", async () => {
    const update = vi.fn(async ({ data }: any) => poolRow(data));
    const transactionClient = {
      proxyPool: { findUnique: vi.fn(async () => poolRow()), update },
      proxyEndpoint: { count: vi.fn(async () => 1) },
    };
    const service = createService({ prisma: { $transaction: vi.fn(async (callback: (client: typeof transactionClient) => unknown) => callback(transactionClient)) } });

    await expect(service.updatePool("pool-1", { perUseCostUsd: 0.0125, perUseSafeMaximumUsd: 0.02 }, "admin-1"))
      .resolves.toMatchObject({ perUseCostUsd: 0.0125, perUseSafeMaximumUsd: 0.02 });
    await expect(service.updatePool("pool-1", { perUseCostUsd: 0.0125, perUseSafeMaximumUsd: null }, "admin-1"))
      .rejects.toBeInstanceOf(BadRequestException);
  });

  it("clears a stale tariff when the paid cost model changes without a replacement", async () => {
    const update = vi.fn(async ({ data }: any) => poolRow(data));
    const transactionClient = {
      proxyPool: { findUnique: vi.fn(async () => poolRow({ perUseCostUsd: 0.01, perUseSafeMaximumUsd: 0.02 })), update },
      proxyEndpoint: { count: vi.fn(async () => 1) },
    };
    const service = createService({ prisma: { $transaction: vi.fn(async (callback: (client: typeof transactionClient) => unknown) => callback(transactionClient)) } });

    await service.updatePool("pool-1", { costModel: "per_request" }, "admin-1");
    expect(update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({
      costModel: "per_request",
      perUseCostUsd: null,
      perUseSafeMaximumUsd: null,
    }) }));
  });

  it("prevents disabling the last working placement pool that serves active endpoints", async () => {
    const update = vi.fn();
    const transactionClient = {
      proxyPool: {
        findUnique: vi.fn(async () => poolRow({
          allowedUse: "legacy; placement",
          endpoints: [{ status: "active", allowedUse: "automation,preflight,placement" }]
        })),
        update
      },
      proxyEndpoint: { count: vi.fn(async () => 0) }
    };
    const transaction = vi.fn(async (callback: (client: typeof transactionClient) => unknown) => callback(transactionClient));
    const service = createService({ prisma: { $transaction: transaction } });

    await expect(service.updatePool("pool-1", { status: "disabled" }, "admin-1")).rejects.toBeInstanceOf(ConflictException);
    expect(update).not.toHaveBeenCalled();
    expect(transactionClient.proxyEndpoint.count).toHaveBeenCalledWith({
      where: expect.objectContaining({
        status: "active",
        poolId: { not: "pool-1" },
        OR: expect.any(Array),
        pool: expect.objectContaining({ is: expect.objectContaining({ status: "active", OR: expect.any(Array) }) })
      })
    });
    expect(transaction).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ isolationLevel: "Serializable" }));
  });

  it("assigns a pool without returning or auditing endpoint credentials", async () => {
    const secretRef = "CANARY_PROXY_SECRET_REF";
    const updatedEndpoint = endpointRow({
      poolId: "pool-disabled",
      secretRef,
      pool: { id: "pool-disabled", name: "Disabled", status: "disabled", allowedUse: "placement", costModel: "fixed" }
    });
    const transactionClient = {
      proxyEndpoint: {
        findUnique: vi.fn(async () => ({ id: "endpoint-1" })),
        update: vi.fn(async () => updatedEndpoint)
      },
      proxyPool: { findUnique: vi.fn(async () => ({ id: "pool-disabled" })) }
    };
    const audit = { write: vi.fn(async () => undefined) };
    const service = createService({
      prisma: { $transaction: vi.fn(async (callback: (client: typeof transactionClient) => unknown) => callback(transactionClient)) },
      audit
    });

    const result = await service.assignPool("endpoint-1", { poolId: "pool-disabled" }, "admin-1");
    const serialized = JSON.stringify([result, audit.write.mock.calls]);

    expect(result).toMatchObject({ poolId: "pool-disabled", placementAvailable: false, credentialsConfigured: true });
    expect(result).not.toHaveProperty("secretRef");
    expect(serialized).not.toContain(secretRef);
    expect(audit.write).toHaveBeenCalledWith(expect.objectContaining({
      userId: "admin-1",
      action: "proxy_endpoints.assign_pool",
      metadata: { poolId: "pool-disabled", placementAvailable: false }
    }));
  });

  it("never treats an endpoint outside an active placement pool as available", () => {
    const base = { status: "active", allowedUse: "placement" };
    expect(isPlacementProxyAvailable({ ...base, pool: { status: "active", allowedUse: "placement" } })).toBe(true);
    expect(isPlacementProxyAvailable({ ...base, pool: null })).toBe(false);
    expect(isPlacementProxyAvailable({ ...base, pool: { status: "disabled", allowedUse: "placement" } })).toBe(false);
    expect(isPlacementProxyAvailable({ ...base, pool: { status: "active", allowedUse: "preflight" } })).toBe(false);
  });

  it("recognizes legacy tokenized placement scopes consistently with runtime selection", () => {
    expect(isPlacementProxyAvailable({
      status: "active",
      allowedUse: "automation,preflight,placement",
      pool: { status: "active", allowedUse: "legacy; placement" }
    })).toBe(true);
  });
});

describe("checkHttpProxy", () => {
  it("builds an authenticated HTTPS CONNECT tunnel request", () => {
    const request = buildHttpProxyConnectRequest({
      targetHost: "api.ipify.org",
      targetPort: 443,
      username: "proxy-user",
      password: "proxy-password"
    });

    expect(request).toContain("CONNECT api.ipify.org:443 HTTP/1.1");
    expect(request).toContain("Proxy-Connection: Keep-Alive");
    expect(request).toContain(`Proxy-Authorization: Basic ${Buffer.from("proxy-user:proxy-password").toString("base64")}`);
    expect(request.endsWith("\r\n\r\n")).toBe(true);
  });

  it("accepts a CONNECT tunnel and rejects proxy authentication failures", () => {
    expect(parseHttpProxyConnectResponse("HTTP/1.1 200 Connection Established\r\n\r\n"))
      .toEqual({ ok: true, detail: "connect_ok" });
    expect(parseHttpProxyConnectResponse("HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n"))
      .toEqual({ ok: false, detail: "HTTP 407" });
    expect(parseHttpProxyConnectResponse("HTTP/1.1 200 Connection")).toBeNull();
  });
});

function createService(overrides: { prisma?: unknown; audit?: unknown } = {}) {
  const prisma = overrides.prisma ?? {};
  const audit = overrides.audit ?? { write: vi.fn(async () => undefined) };
  const scaling = { getPolicy: () => ({ workerConcurrency: 2 }) };
  return new ProxiesService(prisma as never, audit as never, scaling as never);
}

function endpointRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "endpoint-1",
    poolId: "pool-1",
    host: "proxy.example",
    port: 8080,
    protocol: "http",
    provider: "provider",
    type: "datacenter",
    country: "DE",
    status: "active",
    allowedUse: "placement",
    usernameMasked: "us***r",
    secretRef: null,
    errorCount: 0,
    lastCheckedAt: new Date("2026-07-21T00:00:00.000Z"),
    sourceFile: "proxies.txt",
    notes: "healthy",
    createdAt: new Date("2026-07-20T00:00:00.000Z"),
    updatedAt: new Date("2026-07-21T00:00:00.000Z"),
    pool: { id: "pool-1", name: "Production", status: "active", allowedUse: "placement", costModel: "fixed" },
    ...overrides
  };
}

function poolRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "pool-1",
    name: "Production",
    provider: "provider",
    type: "datacenter",
    status: "active",
    allowedUse: "placement",
    errorCount: 0,
    costModel: "fixed",
    perUseCostUsd: null,
    perUseSafeMaximumUsd: null,
    createdAt: new Date("2026-07-20T00:00:00.000Z"),
    updatedAt: new Date("2026-07-21T00:00:00.000Z"),
    endpoints: [] as Array<{ status: string; allowedUse: string | null }>,
    ...overrides
  };
}
