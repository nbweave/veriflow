import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";

export const WORKER_HEARTBEAT_SCHEMA_VERSION = 2;

export type FulfillmentCallbackOutcome = "SUCCEEDED" | "FAILED" | "TIMED_OUT";

export interface FulfillmentCallbackObservation {
  operation: string;
  startedAt: string;
  timeoutMs: number;
}

export interface FulfillmentCallbackSettlement extends FulfillmentCallbackObservation {
  finishedAt: string;
  outcome: FulfillmentCallbackOutcome;
  claimExpiresAt?: string;
}

export interface WorkerProcessingSnapshot {
  activeWorkRef: string | null;
  activeStartedAt: string | null;
  activeAgeMs: number | null;
  activeCallback: {
    operation: string;
    startedAt: string;
    ageMs: number;
    timeoutMs: number;
    hung: boolean;
  } | null;
  hungCallbacks: number;
  stalledFulfillments: number;
  lastSuccessfulSettlementAt: string | null;
  lastSettlementFailureAt: string | null;
  lastSettlementFailureCode: string | null;
}

export interface WorkerHeartbeatSnapshot {
  schemaVersion: typeof WORKER_HEARTBEAT_SCHEMA_VERSION;
  service: "veriflow-worker";
  pid: number;
  ready: boolean;
  startedAt: string;
  lastHeartbeatAt: string;
  build: {
    commit: string;
    builtAt: string;
  };
  runtime: {
    browserExecutionEnabled: boolean;
    registrationMutationEnabled: boolean;
    placementMutationEnabled: boolean;
    fulfillmentConsumerRunning: boolean;
  };
  processing: WorkerProcessingSnapshot;
}

export interface WorkerHeartbeatOptions {
  file: string;
  intervalMs: number;
  isReady: () => boolean | Promise<boolean>;
  now?: () => Date;
  pid?: number;
  buildCommit?: string;
  buildTime?: string;
  runtime: () => WorkerHeartbeatSnapshot["runtime"];
  processing: () => WorkerProcessingSnapshot;
}

type QueueWorkerHealth = Readonly<{
  isRunning(): boolean;
  client: Promise<{ status: string; get(key: string): Promise<unknown> }>;
}>;

export async function canonicalQueueWorkersReady(input: {
  sprint500: QueueWorkerHealth;
  conveyor: QueueWorkerHealth;
  adapterFactory: QueueWorkerHealth;
  fulfillment: QueueWorkerHealth;
  browserExecutionEnabled: boolean;
  processing?: WorkerProcessingSnapshot;
}) {
  const workers = input.browserExecutionEnabled
    ? [input.sprint500, input.conveyor, input.adapterFactory, input.fulfillment]
    : [input.sprint500, input.conveyor, input.adapterFactory];
  if (workers.some((worker) => !worker.isRunning())) return false;
  if ((input.processing?.hungCallbacks ?? 0) > 0 || (input.processing?.stalledFulfillments ?? 0) > 0) return false;
  const clients = await Promise.all(workers.map((worker) => worker.client));
  await Promise.all(clients.map((client, index) => client.get(`veriflow:worker:healthcheck:${index}`)));
  return clients.every((client) => client.status === "ready");
}

export class WorkerHeartbeat {
  private readonly startedAt: string;
  private timer: NodeJS.Timeout | null = null;
  private writing = false;

  constructor(private readonly options: WorkerHeartbeatOptions) {
    this.startedAt = (options.now?.() ?? new Date()).toISOString();
  }

  start() {
    if (this.timer) return;
    void this.writeCurrentStatus();
    this.timer = setInterval(() => void this.writeCurrentStatus(), this.options.intervalMs);
    this.timer.unref?.();
  }

  async stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.writeSnapshot(false);
  }

  async writeCurrentStatus() {
    if (this.writing) return;
    this.writing = true;
    try {
      await this.writeSnapshot(await this.options.isReady());
    } catch (error) {
      console.error(`Worker heartbeat update failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.writing = false;
    }
  }

  private async writeSnapshot(ready: boolean) {
    const now = (this.options.now?.() ?? new Date()).toISOString();
    const snapshot: WorkerHeartbeatSnapshot = {
      schemaVersion: WORKER_HEARTBEAT_SCHEMA_VERSION,
      service: "veriflow-worker",
      pid: this.options.pid ?? process.pid,
      ready,
      startedAt: this.startedAt,
      lastHeartbeatAt: now,
      build: {
        commit: normalizeBuildValue(this.options.buildCommit ?? process.env.VERIFLOW_BUILD_SHA),
        builtAt: normalizeBuildValue(this.options.buildTime ?? process.env.VERIFLOW_BUILD_TIME)
      },
      runtime: this.options.runtime(),
      processing: this.options.processing(),
    };
    const temporaryFile = `${this.options.file}.${snapshot.pid}.tmp`;
    await mkdir(dirname(this.options.file), { recursive: true });
    await writeFile(temporaryFile, `${JSON.stringify(snapshot)}\n`, "utf8");
    await rename(temporaryFile, this.options.file);
  }
}

export async function readWorkerHeartbeat(file: string): Promise<WorkerHeartbeatSnapshot> {
  return JSON.parse(await readFile(file, "utf8")) as WorkerHeartbeatSnapshot;
}

export function validateWorkerHeartbeat(
  snapshot: WorkerHeartbeatSnapshot,
  options: {
    now?: Date;
    maxAgeMs: number;
    expectedBuildCommit?: string;
    processExists?: (pid: number) => boolean;
  }
) {
  if (snapshot.schemaVersion !== WORKER_HEARTBEAT_SCHEMA_VERSION || snapshot.service !== "veriflow-worker") {
    throw new Error("Worker heartbeat format is invalid");
  }
  if (!snapshot.ready) throw new Error("Worker reports that it is not ready");
  if (!Number.isInteger(snapshot.pid) || snapshot.pid <= 0) throw new Error("Worker heartbeat PID is invalid");
  const heartbeatAt = Date.parse(snapshot.lastHeartbeatAt);
  if (!Number.isFinite(heartbeatAt)) throw new Error("Worker heartbeat timestamp is invalid");
  const ageMs = (options.now ?? new Date()).getTime() - heartbeatAt;
  if (ageMs < -5_000 || ageMs > options.maxAgeMs) throw new Error(`Worker heartbeat is stale (${ageMs}ms old)`);
  const expectedCommit = normalizeBuildValue(options.expectedBuildCommit);
  if (expectedCommit !== "unknown" && snapshot.build.commit !== expectedCommit) {
    throw new Error(`Worker build mismatch: expected ${expectedCommit}, got ${snapshot.build.commit}`);
  }
  if (!(options.processExists ?? processExists)(snapshot.pid)) throw new Error(`Worker process ${snapshot.pid} is not running`);
  if (!snapshot.runtime || typeof snapshot.runtime.browserExecutionEnabled !== "boolean"
    || typeof snapshot.runtime.registrationMutationEnabled !== "boolean"
    || typeof snapshot.runtime.placementMutationEnabled !== "boolean"
    || typeof snapshot.runtime.fulfillmentConsumerRunning !== "boolean") {
    throw new Error("Worker heartbeat runtime is invalid");
  }
  if (!snapshot.processing || !Number.isInteger(snapshot.processing.hungCallbacks)
    || !Number.isInteger(snapshot.processing.stalledFulfillments)) {
    throw new Error("Worker heartbeat processing state is invalid");
  }
  if (snapshot.runtime.browserExecutionEnabled && !snapshot.runtime.fulfillmentConsumerRunning) {
    throw new Error("Worker fulfillment consumer is not running");
  }
  if (snapshot.processing.hungCallbacks > 0) throw new Error("Worker callback is hung");
  if (snapshot.processing.stalledFulfillments > 0) throw new Error("Worker fulfillment is stalled");
  return snapshot;
}

/** Process-local progress is diagnostic only. Durable recovery and mutation
 * authority remain owned by the API. */
export class WorkerFulfillmentProgress {
  private readonly context = new AsyncLocalStorage<string>();
  private readonly active = new Map<string, { workRef: string; startedAt: string; claimExpiresAt: string | null }>();
  private readonly callbacks = new Map<string, FulfillmentCallbackObservation>();
  private lastSuccessfulSettlementAt: string | null = null;
  private lastSettlementFailureAt: string | null = null;
  private lastSettlementFailureCode: string | null = null;

  constructor(private readonly now: () => Date = () => new Date()) {}

  run<T>(workRef: string, task: () => Promise<T>) {
    return this.context.run(workRef, task);
  }

  startWork(workRef: string) {
    this.active.set(workRef, { workRef, startedAt: this.now().toISOString(), claimExpiresAt: null });
  }

  recordClaim(claimExpiresAt: string) {
    const active = this.currentActive();
    if (active) active.claimExpiresAt = claimExpiresAt;
  }

  begin(input: FulfillmentCallbackObservation) {
    const workRef = this.currentWorkRef();
    if (workRef) this.callbacks.set(workRef, { ...input });
  }

  end(input: FulfillmentCallbackSettlement) {
    const workRef = this.currentWorkRef();
    const active = workRef ? this.active.get(workRef) : undefined;
    if (active && input.claimExpiresAt && Number.isFinite(Date.parse(input.claimExpiresAt))) {
      active.claimExpiresAt = input.claimExpiresAt;
    }
    const callback = workRef ? this.callbacks.get(workRef) : undefined;
    if (workRef && callback?.operation === input.operation && callback.startedAt === input.startedAt) this.callbacks.delete(workRef);
  }

  settleSucceeded(finishedAt = this.now().toISOString()) {
    this.lastSuccessfulSettlementAt = finishedAt;
    this.clearCurrent();
  }

  settleFailed(error: unknown, failedAt = this.now().toISOString()) {
    this.lastSettlementFailureAt = failedAt;
    this.lastSettlementFailureCode = safeFailureCode(error);
    this.clearCurrent();
  }

  snapshot(): WorkerProcessingSnapshot {
    const now = this.now().getTime();
    const activeRows = [...this.active.values()].sort((left, right) => left.startedAt.localeCompare(right.startedAt));
    const active = activeRows[0] ?? null;
    const callbackRows = [...this.callbacks.values()].sort((left, right) => left.startedAt.localeCompare(right.startedAt));
    const callback = callbackRows[0] ?? null;
    const activeStarted = active ? Date.parse(active.startedAt) : NaN;
    const activeAgeMs = Number.isFinite(activeStarted) ? Math.max(0, now - activeStarted) : null;
    const callbackStarted = callback ? Date.parse(callback.startedAt) : NaN;
    const callbackAgeMs = Number.isFinite(callbackStarted) ? Math.max(0, now - callbackStarted) : null;
    const callbackHung = Boolean(callback && callbackAgeMs !== null && callbackAgeMs > callback.timeoutMs);
    const hungCallbacks = callbackRows.filter((row) => now - Date.parse(row.startedAt) > row.timeoutMs).length;
    const stalledFulfillments = activeRows.filter((row) => row.claimExpiresAt && now > Date.parse(row.claimExpiresAt)).length;
    return Object.freeze({
      activeWorkRef: active?.workRef ?? null,
      activeStartedAt: active?.startedAt ?? null,
      activeAgeMs,
      activeCallback: callback && callbackAgeMs !== null ? {
        operation: callback.operation,
        startedAt: callback.startedAt,
        ageMs: callbackAgeMs,
        timeoutMs: callback.timeoutMs,
        hung: callbackHung,
      } : null,
      hungCallbacks,
      stalledFulfillments,
      lastSuccessfulSettlementAt: this.lastSuccessfulSettlementAt,
      lastSettlementFailureAt: this.lastSettlementFailureAt,
      lastSettlementFailureCode: this.lastSettlementFailureCode,
    });
  }

  private currentWorkRef() {
    return this.context.getStore() ?? (this.active.size === 1 ? this.active.keys().next().value as string : undefined);
  }

  private currentActive() {
    const workRef = this.currentWorkRef();
    return workRef ? this.active.get(workRef) : undefined;
  }

  private clearCurrent() {
    const workRef = this.currentWorkRef();
    if (!workRef) return;
    this.callbacks.delete(workRef);
    this.active.delete(workRef);
  }
}

function processExists(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function normalizeBuildValue(value: string | undefined) {
  return value?.trim() || "unknown";
}

function safeFailureCode(error: unknown) {
  const code = error && typeof error === "object" && "code" in error
    ? (error as { code?: unknown }).code
    : error instanceof Error ? error.message : null;
  if (typeof code !== "string") return "FULFILLMENT_SETTLEMENT_FAILED";
  const normalized = code.toUpperCase().replace(/[^A-Z0-9]+/gu, "_").replace(/^_+|_+$/gu, "").slice(0, 128);
  return /^[A-Z][A-Z0-9_]{0,127}$/u.test(normalized) ? normalized : "FULFILLMENT_SETTLEMENT_FAILED";
}
