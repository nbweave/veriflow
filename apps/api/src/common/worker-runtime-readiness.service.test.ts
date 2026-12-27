import { ConfigService } from "@nestjs/config";
import { describe, expect, it, vi } from "vitest";
import {
  validateWorkerRuntimeHeartbeat,
  WorkerRuntimeReadinessService,
  type WorkerRuntimeHeartbeatSnapshot,
} from "./worker-runtime-readiness.service";

describe("WorkerRuntimeReadinessService", () => {
  it("requires the API flag, exact worker build and a live fulfillment consumer", async () => {
    const service = new WorkerRuntimeReadinessService(new ConfigService({
      VERIFLOW_BUILD_SHA: "a".repeat(40),
      BROWSER_EXECUTION_ENABLED: "true",
      REGISTRATION_MUTATION_ENABLED: "true",
      PLACEMENT_MUTATION_ENABLED: "true",
    }));
    vi.spyOn(service, "readHeartbeat").mockResolvedValue(heartbeat());

    await expect(service.inspect()).resolves.toEqual({
      apiBrowserExecutionEnabled: true,
      apiRegistrationMutationEnabled: true,
      apiPlacementMutationEnabled: true,
      workerBrowserExecutionEnabled: true,
      workerRegistrationMutationEnabled: true,
      workerPlacementMutationEnabled: true,
      workerFulfillmentConsumerRunning: true,
      workerHeartbeatReady: true,
      ready: true,
      blockers: [],
    });
  });

  it("fails closed when flags and heartbeat are unavailable", async () => {
    const service = new WorkerRuntimeReadinessService(new ConfigService());
    vi.spyOn(service, "readHeartbeat").mockRejectedValue(new Error("ENOENT /secret/path"));

    await expect(service.inspect()).resolves.toEqual({
      apiBrowserExecutionEnabled: false,
      apiRegistrationMutationEnabled: false,
      apiPlacementMutationEnabled: false,
      workerBrowserExecutionEnabled: false,
      workerRegistrationMutationEnabled: false,
      workerPlacementMutationEnabled: false,
      workerFulfillmentConsumerRunning: false,
      workerHeartbeatReady: false,
      ready: false,
      blockers: [
        "API_BROWSER_EXECUTION_DISABLED",
        "API_REGISTRATION_MUTATION_DISABLED",
        "API_PLACEMENT_MUTATION_DISABLED",
        "WORKER_HEARTBEAT_UNAVAILABLE",
      ],
    });
  });

  it("does not let exact durable authority bypass process-wide kill switches", async () => {
    const service = new WorkerRuntimeReadinessService(new ConfigService({ VERIFLOW_BUILD_SHA: "a".repeat(40) }));
    vi.spyOn(service, "readHeartbeat").mockResolvedValue(heartbeat({
      registrationMutationEnabled: false,
      placementMutationEnabled: false,
    }));

    await expect(service.inspectExactAuthority()).resolves.toMatchObject({
      ready: false,
      blockers: expect.arrayContaining([
        "API_BROWSER_EXECUTION_DISABLED",
        "API_REGISTRATION_MUTATION_DISABLED",
        "API_PLACEMENT_MUTATION_DISABLED",
        "WORKER_REGISTRATION_MUTATION_DISABLED",
        "WORKER_PLACEMENT_MUTATION_DISABLED",
      ]),
      apiBrowserExecutionEnabled: false,
      workerBrowserExecutionEnabled: true,
      workerFulfillmentConsumerRunning: true,
    });
  });

  it("rejects stale, mismatched and incomplete schema-v2 snapshots", () => {
    const value = heartbeat();
    expect(() => validateWorkerRuntimeHeartbeat(value, {
      now: new Date("2026-08-21T12:00:46.000Z"),
      maxAgeMs: 45_000,
    })).toThrow("WORKER_HEARTBEAT_STALE");
    expect(() => validateWorkerRuntimeHeartbeat(value, {
      now: new Date("2026-08-21T12:00:10.000Z"),
      maxAgeMs: 45_000,
      expectedBuildCommit: "b".repeat(40),
    })).toThrow("WORKER_BUILD_MISMATCH");
    expect(() => validateWorkerRuntimeHeartbeat({ ...value, runtime: undefined } as never, {
      now: new Date("2026-08-21T12:00:10.000Z"),
      maxAgeMs: 45_000,
    })).toThrow("WORKER_HEARTBEAT_RUNTIME_INVALID");
  });
});

function heartbeat(runtime: Partial<WorkerRuntimeHeartbeatSnapshot["runtime"]> = {}): WorkerRuntimeHeartbeatSnapshot {
  return {
    schemaVersion: 2,
    service: "veriflow-worker",
    pid: 42,
    ready: true,
    startedAt: "2026-08-21T11:00:00.000Z",
    lastHeartbeatAt: "2026-08-21T12:00:00.000Z",
    build: { commit: "a".repeat(40), builtAt: "2026-08-21T10:00:00.000Z" },
    runtime: {
      browserExecutionEnabled: true,
      registrationMutationEnabled: true,
      placementMutationEnabled: true,
      fulfillmentConsumerRunning: true,
      ...runtime,
    },
    processing: {
      activeWorkRef: null,
      activeStartedAt: null,
      activeAgeMs: null,
      activeCallback: null,
      hungCallbacks: 0,
      stalledFulfillments: 0,
      lastSuccessfulSettlementAt: "2026-08-21T11:59:00.000Z",
      lastSettlementFailureAt: null,
      lastSettlementFailureCode: null,
    },
  };
}
