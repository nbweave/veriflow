import { METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants";
import { RequestMethod } from "@nestjs/common";
import { describe, expect, it, vi } from "vitest";
import { PlatformRunsController } from "./platform-runs.controller";

describe("PlatformRunsController", () => {
  it("applies read-only filtering and pagination through the service", async () => {
    const listReadOnly = vi.fn(async () => ({ items: [], total: 0, page: 1, limit: 10 }));
    const controller = new PlatformRunsController({ listReadOnly, getRun: vi.fn(), listEvents: vi.fn(), listEvidence: vi.fn() } as never, { enabled: () => true } as never, { readiness: vi.fn() } as never, { rank: vi.fn() } as never, { list: vi.fn(), prepare: vi.fn() } as never, { preflight: vi.fn(), start: vi.fn() } as never, { forensic: vi.fn(), listPlans: vi.fn(), prepare: vi.fn(), preflight: vi.fn() } as never, { dashboard: vi.fn() } as never, { preview: vi.fn() } as never);
    await expect(controller.list({ status: "analyzing" as never, siteId: "site-1", createdFrom: "2026-08-01T00:00:00.000Z", sort: "startedAt", direction: "asc", page: 1, limit: 10 })).resolves.toMatchObject({ page: 1, limit: 10 });
    expect(listReadOnly).toHaveBeenCalledWith(expect.objectContaining({ status: "analyzing", siteId: "site-1", sort: "startedAt", direction: "asc", page: 1, limit: 10 }));
  });

  it("does not expose a direct agent-workflow mutation ingress", () => {
    const prototype = PlatformRunsController.prototype as unknown as Record<string, unknown>;
    const routes = Object.getOwnPropertyNames(prototype)
      .map((name) => prototype[name])
      .filter((handler): handler is (...args: unknown[]) => unknown => typeof handler === "function")
      .map((handler) => ({ path: Reflect.getMetadata(PATH_METADATA, handler), method: Reflect.getMetadata(METHOD_METADATA, handler) }));

    expect("advanceWorkflow" in prototype).toBe(false);
    expect(routes).not.toContainEqual({ path: ":id/advance", method: RequestMethod.POST });
    expect("startDiscovery" in prototype).toBe(false);
    expect(routes).not.toContainEqual({ path: "contract-completion/plans/:planId/start", method: RequestMethod.POST });
    expect("createCanary" in prototype).toBe(false);
    expect(routes).not.toContainEqual({ path: "canary", method: RequestMethod.POST });
  });
});
