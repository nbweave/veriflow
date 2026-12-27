import { readFile } from "node:fs/promises";
import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";

export const WORKER_RUNTIME_HEARTBEAT_SCHEMA_VERSION = 2;

export type WorkerRuntimeHeartbeatSnapshot = Readonly<{
  schemaVersion: typeof WORKER_RUNTIME_HEARTBEAT_SCHEMA_VERSION;
  service: "veriflow-worker";
  pid: number;
  ready: boolean;
  startedAt: string;
  lastHeartbeatAt: string;
  build: { commit: string; builtAt: string };
  runtime: {
    browserExecutionEnabled: boolean;
    registrationMutationEnabled: boolean;
    placementMutationEnabled: boolean;
    fulfillmentConsumerRunning: boolean;
  };
  processing: {
    activeWorkRef: string | null;
    activeStartedAt: string | null;
    activeAgeMs: number | null;
    activeCallback: { operation: string; startedAt: string; ageMs: number; timeoutMs: number; hung: boolean } | null;
    hungCallbacks: number;
    stalledFulfillments: number;
    lastSuccessfulSettlementAt: string | null;
    lastSettlementFailureAt: string | null;
    lastSettlementFailureCode: string | null;
  };
}>;

export type WorkerRuntimeReadiness = Readonly<{
  apiBrowserExecutionEnabled: boolean;
  apiRegistrationMutationEnabled: boolean;
  apiPlacementMutationEnabled: boolean;
  workerBrowserExecutionEnabled: boolean;
  workerRegistrationMutationEnabled: boolean;
  workerPlacementMutationEnabled: boolean;
  workerFulfillmentConsumerRunning: boolean;
  workerHeartbeatReady: boolean;
  ready: boolean;
  blockers: string[];
}>;

@Injectable()
export class WorkerRuntimeReadinessService {
  constructor(
    private readonly config: ConfigService,
  ) {}

  async inspect(): Promise<WorkerRuntimeReadiness> {
    const apiBrowserExecutionEnabled = this.config.get<string>("BROWSER_EXECUTION_ENABLED") === "true";
    const apiRegistrationMutationEnabled = this.config.get<string>("REGISTRATION_MUTATION_ENABLED") === "true";
    const apiPlacementMutationEnabled = this.config.get<string>("PLACEMENT_MUTATION_ENABLED") === "true";
    const blockers: string[] = [];
    if (!apiBrowserExecutionEnabled) blockers.push("API_BROWSER_EXECUTION_DISABLED");
    if (!apiRegistrationMutationEnabled) blockers.push("API_REGISTRATION_MUTATION_DISABLED");
    if (!apiPlacementMutationEnabled) blockers.push("API_PLACEMENT_MUTATION_DISABLED");

    let snapshot: WorkerRuntimeHeartbeatSnapshot | null = null;
    try {
      snapshot = await this.readHeartbeat();
    } catch (error) {
      blockers.push(safeHeartbeatBlocker(error));
    }
    const workerBrowserExecutionEnabled = snapshot?.runtime.browserExecutionEnabled === true;
    const workerRegistrationMutationEnabled = snapshot?.runtime.registrationMutationEnabled === true;
    const workerPlacementMutationEnabled = snapshot?.runtime.placementMutationEnabled === true;
    const workerFulfillmentConsumerRunning = snapshot?.runtime.fulfillmentConsumerRunning === true;
    const workerHeartbeatReady = snapshot?.ready === true;
    if (snapshot && !workerHeartbeatReady) blockers.push("WORKER_HEARTBEAT_NOT_READY");
    if (snapshot && !workerBrowserExecutionEnabled) blockers.push("WORKER_BROWSER_EXECUTION_DISABLED");
    if (snapshot && !workerRegistrationMutationEnabled) blockers.push("WORKER_REGISTRATION_MUTATION_DISABLED");
    if (snapshot && !workerPlacementMutationEnabled) blockers.push("WORKER_PLACEMENT_MUTATION_DISABLED");
    if (snapshot && !workerFulfillmentConsumerRunning) blockers.push("WORKER_FULFILLMENT_CONSUMER_STOPPED");
    if (snapshot && snapshot.processing.hungCallbacks > 0) blockers.push("WORKER_CALLBACK_HUNG");
    if (snapshot && snapshot.processing.stalledFulfillments > 0) blockers.push("WORKER_FULFILLMENT_STALLED");

    const uniqueBlockers = [...new Set(blockers)];
    return Object.freeze({
      apiBrowserExecutionEnabled,
      apiRegistrationMutationEnabled,
      apiPlacementMutationEnabled,
      workerBrowserExecutionEnabled,
      workerRegistrationMutationEnabled,
      workerPlacementMutationEnabled,
      workerFulfillmentConsumerRunning,
      workerHeartbeatReady,
      ready: uniqueBlockers.length === 0,
      blockers: uniqueBlockers,
    });
  }

  /** Exact durable authorities are additional scope, not a replacement for
   * the permanent process-wide kill switches. */
  async inspectExactAuthority(): Promise<WorkerRuntimeReadiness> {
    return exactAuthorityRuntimeReadiness(await this.inspect());
  }

  async readHeartbeat(): Promise<WorkerRuntimeHeartbeatSnapshot> {
    const file = this.config.get<string>("WORKER_HEARTBEAT_FILE")?.trim() || "/app/artifacts/worker-heartbeat.json";
    const content = await readFile(file, "utf8");
    const snapshot = JSON.parse(content) as WorkerRuntimeHeartbeatSnapshot;
    validateWorkerRuntimeHeartbeat(snapshot, {
      maxAgeMs: positiveInteger(this.config.get<string>("WORKER_HEARTBEAT_MAX_AGE_MS"), 45_000),
      expectedBuildCommit: this.config.get<string>("VERIFLOW_BUILD_SHA")?.trim(),
    });
    return snapshot;
  }

  async diagnostics(): Promise<WorkerRuntimeHeartbeatSnapshot | null> {
    try {
      return await this.readHeartbeat();
    } catch {
      return null;
    }
  }
}

export function exactAuthorityRuntimeReadiness(runtime: WorkerRuntimeReadiness): WorkerRuntimeReadiness {
  return runtime;
}

export function validateWorkerRuntimeHeartbeat(
  snapshot: WorkerRuntimeHeartbeatSnapshot,
  options: { now?: Date; maxAgeMs: number; expectedBuildCommit?: string },
) {
  if (!snapshot || snapshot.schemaVersion !== WORKER_RUNTIME_HEARTBEAT_SCHEMA_VERSION || snapshot.service !== "veriflow-worker") {
    throw new Error("WORKER_HEARTBEAT_FORMAT_INVALID");
  }
  if (!Number.isInteger(snapshot.pid) || snapshot.pid <= 0) throw new Error("WORKER_HEARTBEAT_PID_INVALID");
  if (!snapshot.runtime || typeof snapshot.runtime.browserExecutionEnabled !== "boolean"
    || typeof snapshot.runtime.registrationMutationEnabled !== "boolean"
    || typeof snapshot.runtime.placementMutationEnabled !== "boolean"
    || typeof snapshot.runtime.fulfillmentConsumerRunning !== "boolean") {
    throw new Error("WORKER_HEARTBEAT_RUNTIME_INVALID");
  }
  if (!snapshot.processing || !Number.isInteger(snapshot.processing.hungCallbacks)
    || !Number.isInteger(snapshot.processing.stalledFulfillments)) {
    throw new Error("WORKER_HEARTBEAT_PROCESSING_INVALID");
  }
  const heartbeatAt = Date.parse(snapshot.lastHeartbeatAt);
  if (!Number.isFinite(heartbeatAt)) throw new Error("WORKER_HEARTBEAT_TIMESTAMP_INVALID");
  const ageMs = (options.now ?? new Date()).getTime() - heartbeatAt;
  if (ageMs < -5_000 || ageMs > options.maxAgeMs) throw new Error("WORKER_HEARTBEAT_STALE");
  const expectedCommit = options.expectedBuildCommit?.trim();
  if (expectedCommit && expectedCommit !== "unknown" && snapshot.build?.commit !== expectedCommit) {
    throw new Error("WORKER_BUILD_MISMATCH");
  }
  return snapshot;
}

function safeHeartbeatBlocker(error: unknown) {
  const code = error instanceof Error ? error.message : "WORKER_HEARTBEAT_UNAVAILABLE";
  return /^[A-Z][A-Z0-9_]{0,127}$/u.test(code) ? code : "WORKER_HEARTBEAT_UNAVAILABLE";
}

function positiveInteger(value: string | undefined, fallback: number) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}
