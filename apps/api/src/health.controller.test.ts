import { describe, expect, it, vi } from "vitest";
import { deploymentMetadata, HealthController } from "./health.controller";

describe("health controller", () => {
  it("exposes immutable image build metadata", () => {
    expect(
      deploymentMetadata({
        VERIFLOW_BUILD_SHA: "abc123",
        VERIFLOW_BUILD_TIME: "2026-07-16T12:00:00.000Z"
      })
    ).toEqual({ commit: "abc123", builtAt: "2026-07-16T12:00:00.000Z" });
  });

  it("uses explicit unknown values outside a stamped image", async () => {
    expect(deploymentMetadata({})).toEqual({ commit: "unknown", builtAt: "unknown" });
    const controller = healthController(recoverySnapshot());
    expect(controller.get()).toMatchObject({ status: "ok", service: "veriflow-api" });
    await expect(controller.ready()).resolves.toMatchObject({ status: "ok", dependencies: { postgres: "ok", redis: "ok", recovery: "ok" }, recovery: { status: "ok", consecutiveFailures: 0 } });
  });

  it("reports degraded readiness after three consecutive recovery failures", async () => {
    await expect(healthController(recoverySnapshot({ consecutiveFailures: 3, lastFailureCode: "P1001" })).ready()).resolves.toMatchObject({
      status: "degraded",
      dependencies: { postgres: "ok", redis: "ok", recovery: "degraded" },
      recovery: { status: "degraded", consecutiveFailures: 3, lastFailureCode: "P1001" },
    });
  });

  it("stays initializing until the first recovery succeeds and exposes prepared mutation authority", async () => {
    await expect(healthController(recoverySnapshot({ lastSuccessAt: null }), 1).ready()).resolves.toMatchObject({
      status: "initializing",
      dependencies: { recovery: "initializing" },
      mutationAuthority: { prepared: 1 },
    });
  });

  it("degrades live readiness when the API expects browser execution but the worker is not processing", async () => {
    const controller = healthController(recoverySnapshot(), 0, {
      apiBrowserExecutionEnabled: true,
      apiRegistrationMutationEnabled: true,
      apiPlacementMutationEnabled: true,
      workerBrowserExecutionEnabled: true,
      workerRegistrationMutationEnabled: true,
      workerPlacementMutationEnabled: true,
      workerFulfillmentConsumerRunning: false,
      workerHeartbeatReady: true,
      ready: false,
      blockers: ["WORKER_FULFILLMENT_CONSUMER_STOPPED"],
    });

    await expect(controller.ready()).resolves.toMatchObject({
      status: "degraded",
      dependencies: { fulfillmentWorker: "degraded" },
      worker: { status: "degraded", livePlacementReady: false },
    });
  });
});

function healthController(
  recovery: ReturnType<typeof recoverySnapshot>,
  preparedMutationIntents = 0,
  runtime = {
    apiBrowserExecutionEnabled: false,
    apiRegistrationMutationEnabled: false,
    apiPlacementMutationEnabled: false,
    workerBrowserExecutionEnabled: false,
    workerRegistrationMutationEnabled: false,
    workerPlacementMutationEnabled: false,
    workerFulfillmentConsumerRunning: false,
    workerHeartbeatReady: true,
    ready: false,
    blockers: ["API_BROWSER_EXECUTION_DISABLED", "WORKER_BROWSER_EXECUTION_DISABLED"],
  },
) {
  return new HealthController(
    { $queryRaw: vi.fn(async () => [1]), placementMutationIntent: { count: vi.fn(async () => preparedMutationIntents) } } as never,
    { getCanonicalQueueSnapshot: vi.fn(async () => ({ placementFulfillments: { waiting: 0 } })) } as never,
    { snapshot: vi.fn(() => recovery) } as never,
    {
      inspect: vi.fn(async () => runtime),
      diagnostics: vi.fn(async () => ({ processing: { hungCallbacks: 0, stalledFulfillments: 0, lastSuccessfulSettlementAt: null } })),
    } as never,
  );
}

function recoverySnapshot(overrides: Record<string, unknown> = {}) {
  return {
    running: false,
    lastStartedAt: null,
    lastSuccessAt: "2026-08-20T12:00:00.000Z",
    lastFailureAt: null,
    consecutiveFailures: 0,
    lastRecoveredCount: 0,
    lastFailureCode: null,
    ...overrides,
  };
}
