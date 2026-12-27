import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { canonicalQueueWorkersReady, readWorkerHeartbeat, validateWorkerHeartbeat, WorkerFulfillmentProgress, WorkerHeartbeat, type WorkerHeartbeatSnapshot } from "./worker-health";

const idleProcessing = {
  activeWorkRef: null, activeStartedAt: null, activeAgeMs: null, activeCallback: null,
  hungCallbacks: 0, stalledFulfillments: 0, lastSuccessfulSettlementAt: null,
  lastSettlementFailureAt: null, lastSettlementFailureCode: null,
};

describe("worker heartbeat", () => {
  it("keeps the process ready when the intentionally disabled fulfillment consumer is not running", async () => {
    const queue = (running: boolean, status = "ready") => ({
      isRunning: () => running,
      client: Promise.resolve({ status, get: vi.fn(async () => null) }),
    });
    const sprint500 = queue(true);
    const conveyor = queue(true);
    const adapterFactory = queue(true);
    const fulfillment = queue(false);

    await expect(canonicalQueueWorkersReady({ sprint500, conveyor, adapterFactory, fulfillment, browserExecutionEnabled: false })).resolves.toBe(true);
    await expect(canonicalQueueWorkersReady({ sprint500, conveyor, adapterFactory, fulfillment, browserExecutionEnabled: true })).resolves.toBe(false);
  });

  it("requires the dedicated conveyor consumer even when browser execution is disabled", async () => {
    const queue = (running: boolean) => ({
      isRunning: () => running,
      client: Promise.resolve({ status: "ready", get: vi.fn(async () => null) }),
    });

    await expect(canonicalQueueWorkersReady({
      sprint500: queue(true),
      conveyor: queue(false),
      adapterFactory: queue(true),
      fulfillment: queue(false),
      browserExecutionEnabled: false,
    })).resolves.toBe(false);
  });
  it("writes an atomic ready heartbeat with build metadata", async () => {
    const root = await mkdtemp(join(tmpdir(), "veriflow-worker-health-"));
    const file = join(root, "nested", "heartbeat.json");
    const now = new Date("2026-07-16T12:00:00.000Z");
    const heartbeat = new WorkerHeartbeat({
      file,
      intervalMs: 60_000,
      isReady: () => true,
      now: () => now,
      pid: 42,
      buildCommit: "abc123",
      buildTime: "2026-07-16T11:00:00.000Z",
      runtime: () => ({
        browserExecutionEnabled: true,
        registrationMutationEnabled: true,
        placementMutationEnabled: true,
        fulfillmentConsumerRunning: true,
      }),
      processing: () => idleProcessing,
    });

    await heartbeat.writeCurrentStatus();
    const snapshot = await readWorkerHeartbeat(file);

    expect(snapshot).toMatchObject({
      service: "veriflow-worker",
      pid: 42,
      ready: true,
      lastHeartbeatAt: now.toISOString(),
      build: { commit: "abc123", builtAt: "2026-07-16T11:00:00.000Z" }
    });
  });

  it("rejects stale, stopped and mismatched worker processes", () => {
    const snapshot: WorkerHeartbeatSnapshot = {
      schemaVersion: 2,
      service: "veriflow-worker",
      pid: 42,
      ready: true,
      startedAt: "2026-07-16T11:59:00.000Z",
      lastHeartbeatAt: "2026-07-16T12:00:00.000Z",
      build: { commit: "abc123", builtAt: "2026-07-16T11:00:00.000Z" },
      runtime: {
        browserExecutionEnabled: true,
        registrationMutationEnabled: true,
        placementMutationEnabled: true,
        fulfillmentConsumerRunning: true,
      },
      processing: idleProcessing,
    };

    expect(() =>
      validateWorkerHeartbeat(snapshot, {
        now: new Date("2026-07-16T12:00:46.000Z"),
        maxAgeMs: 45_000,
        processExists: () => true
      })
    ).toThrow(/stale/);
    expect(() =>
      validateWorkerHeartbeat(snapshot, {
        now: new Date("2026-07-16T12:00:10.000Z"),
        maxAgeMs: 45_000,
        expectedBuildCommit: "def456",
        processExists: () => true
      })
    ).toThrow(/build mismatch/);
    expect(() =>
      validateWorkerHeartbeat(snapshot, {
        now: new Date("2026-07-16T12:00:10.000Z"),
        maxAgeMs: 45_000,
        processExists: () => false
      })
    ).toThrow(/not running/);
  });

  it("marks an over-deadline callback and fulfillment claim as unhealthy until the work settles", async () => {
    let now = new Date("2026-07-16T12:00:00.000Z");
    const progress = new WorkerFulfillmentProgress(() => now);
    progress.startWork("work-1");
    progress.recordClaim("2026-07-16T12:00:05.000Z");
    progress.begin({ operation: "plan", startedAt: now.toISOString(), timeoutMs: 3_000 });
    now = new Date("2026-07-16T12:00:06.000Z");

    expect(progress.snapshot()).toMatchObject({
      activeWorkRef: "work-1",
      activeAgeMs: 6_000,
      activeCallback: { operation: "plan", ageMs: 6_000, hung: true },
      hungCallbacks: 1,
      stalledFulfillments: 1,
    });
    const queue = () => ({
      isRunning: () => true,
      client: Promise.resolve({ status: "ready", get: vi.fn(async () => null) }),
    });
    await expect(canonicalQueueWorkersReady({
      sprint500: queue(), conveyor: queue(), adapterFactory: queue(), fulfillment: queue(), browserExecutionEnabled: true,
      processing: progress.snapshot(),
    })).resolves.toBe(false);

    progress.settleSucceeded();
    expect(progress.snapshot()).toMatchObject({
      activeWorkRef: null,
      hungCallbacks: 0,
      stalledFulfillments: 0,
      lastSuccessfulSettlementAt: now.toISOString(),
    });
  });

  it("uses a renewed callback claim deadline instead of reporting a false stall", () => {
    let now = new Date("2026-07-16T12:00:00.000Z");
    const progress = new WorkerFulfillmentProgress(() => now);
    progress.startWork("work-1");
    progress.recordClaim("2026-07-16T12:00:45.000Z");
    progress.begin({ operation: "plan-lease", startedAt: now.toISOString(), timeoutMs: 15_000 });
    progress.end({
      operation: "plan-lease",
      startedAt: now.toISOString(),
      finishedAt: "2026-07-16T12:00:01.000Z",
      timeoutMs: 15_000,
      outcome: "SUCCEEDED",
      claimExpiresAt: "2026-07-16T12:02:00.000Z",
    });
    now = new Date("2026-07-16T12:00:50.000Z");

    expect(progress.snapshot()).toMatchObject({ hungCallbacks: 0, stalledFulfillments: 0 });
  });

  it("retains the exact callback timeout class in worker health", () => {
    const progress = new WorkerFulfillmentProgress(() => new Date("2026-07-16T12:00:00.000Z"));
    progress.startWork("work-1");
    progress.settleFailed({ code: "API_TIMEOUT:PLACEMENT_FULFILLMENT_PLAN_TIMED_OUT" });

    expect(progress.snapshot().lastSettlementFailureCode)
      .toBe("API_TIMEOUT_PLACEMENT_FULFILLMENT_PLAN_TIMED_OUT");
  });

  it("tracks concurrent fulfillment claims independently", async () => {
    let now = new Date("2026-07-16T12:00:00.000Z");
    const progress = new WorkerFulfillmentProgress(() => now);
    await Promise.all([
      progress.run("work-1", async () => {
        progress.startWork("work-1");
        progress.recordClaim("2026-07-16T12:00:05.000Z");
      }),
      progress.run("work-2", async () => {
        progress.startWork("work-2");
        progress.recordClaim("2026-07-16T12:01:00.000Z");
      }),
    ]);
    now = new Date("2026-07-16T12:00:06.000Z");

    expect(progress.snapshot()).toMatchObject({ activeWorkRef: "work-1", stalledFulfillments: 1 });
    await progress.run("work-1", async () => progress.settleSucceeded());
    expect(progress.snapshot()).toMatchObject({ activeWorkRef: "work-2", stalledFulfillments: 0 });
  });
});
