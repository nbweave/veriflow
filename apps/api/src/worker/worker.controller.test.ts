import { METHOD_METADATA, PATH_METADATA } from "@nestjs/common/constants";
import { describe, expect, it, vi } from "vitest";
import { WorkerController } from "./worker.controller";

describe("WorkerController canonical worker surface", () => {
  it("exposes canonical/read-only worker routes but no legacy Job callbacks", () => {
    const routes = controllerRoutes(WorkerController);

    expect(routes).toContain("placement-conveyors/:id/process-next");
    expect(routes).toContain("adapter-factory/http-batches/:id/process");
    expect(routes).toContain("sprint500/registration-map-backfill-results");
    expect(routes).toContain("sprint500/placement-opportunity-results");
    expect(routes).toContain("sprint500/email-preflight-candidates");
    expect(routes).toContain("sprint500/email-preflight-results");
    expect(routes).not.toContain("sprint500/registration-candidates");
    expect(routes).not.toContain("sprint500/registration-sessions/reserve");
    expect(routes).not.toContain("sprint500/registration-results");
    expect(routes).not.toContain("sprint500/registration-batches/finalize");
    expect(routes).not.toContain("sprint500/email-activation-links/poll");
    expect(routes).not.toContain("sprint500/placement-candidates");
    expect(routes).not.toContain("sprint500/placement-maps");
    expect(routes).not.toContain("sprint500/placement-results");
    expect(routes).not.toContain("sprint500/placement-batches/finalize");
    expect(routes).not.toContain("jobs/:id");
    expect(routes).not.toContain("jobs/:id/start");
    expect(routes).not.toContain("jobs/:id/mutation-start");
    expect(routes).not.toContain("jobs/:id/result");
    expect(routes).not.toContain("jobs/:id/error");
  });

  it("rejects mutation proxy reservations before calling a Sprint500 service", () => {
    const reserveRegistration = vi.fn();
    const reservePlacement = vi.fn();
    const controller = new WorkerController(
      { reserveActiveProxies: reserveRegistration } as never,
      { reserveActiveProxies: reservePlacement } as never,
      {} as never,
      {} as never,
      {} as never,
    );

    expect(() => controller.reserveSprint500RegistrationProxies({
      limit: 1,
      candidateCount: 1,
      concurrency: 1,
      purpose: "registration" as never
    })).toThrow("SPRINT500_REGISTRATION_MUTATION_RETIRED");
    expect(() => controller.reserveSprint500PlacementProxies({
      limit: 1,
      candidateCount: 1,
      concurrency: 1,
      purpose: "authenticated_placement" as never
    })).toThrow("SPRINT500_PLACEMENT_MUTATION_RETIRED");
    expect(reserveRegistration).not.toHaveBeenCalled();
    expect(reservePlacement).not.toHaveBeenCalled();
  });

  it("routes adapter-factory delivery through the Site Laboratory lifecycle", async () => {
    const processBatchFromWorker = vi.fn(async () => ({ id: "batch-1", status: "completed" }));
    const controller = new WorkerController({} as never, {} as never, {} as never, {} as never, { processBatchFromWorker } as never);

    await expect(controller.processAdapterFactoryHttpBatch("batch-1")).resolves.toEqual({ id: "batch-1", status: "completed" });

    expect(processBatchFromWorker).toHaveBeenCalledWith("batch-1");
  });
});

function controllerRoutes(controller: Function) {
  const prototype = controller.prototype as Record<string, object>;
  return Object.getOwnPropertyNames(prototype)
    .filter((name) => name !== "constructor")
    .filter((name) => Reflect.getMetadata(METHOD_METADATA, prototype[name]!) !== undefined)
    .map((name) => Reflect.getMetadata(PATH_METADATA, prototype[name]!) as string);
}
