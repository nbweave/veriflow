import { Injectable, OnModuleDestroy, ServiceUnavailableException } from "@nestjs/common";
import {
  ADAPTER_FACTORY_WORK_QUEUE_JOB_NAME,
  ADAPTER_FACTORY_WORK_QUEUE_NAME,
  FULFILLMENT_WORK_QUEUE_JOB_NAME,
  FULFILLMENT_WORK_QUEUE_NAME,
  PLACEMENT_CONVEYOR_WORK_QUEUE_JOB_NAME,
  PLACEMENT_CONVEYOR_WORK_QUEUE_NAME,
  SPRINT500_BATCH_QUEUE_JOB_NAME,
  SPRINT500_BATCH_QUEUE_NAME,
  type AdapterFactoryWorkQueueData,
  type FulfillmentWorkQueueData,
  type PlacementConveyorWorkQueueData,
  type Sprint500BatchQueueData,
  type Sprint500PlacementScanBatchStats,
  type Sprint500PlacementScanBatchSummary,
  type Sprint500ScanBatchState,
  type Sprint500ScanBatchStats,
  type Sprint500ScanBatchSummary
} from "@veriflow/shared";
import { ConfigService } from "@nestjs/config";
import { Queue, type JobsOptions, type RedisOptions } from "bullmq";
import { LEGACY_PLACEMENT_EXECUTION_RETIRED } from "./legacy-placement-execution";
import { ScalingService } from "./scaling.service";

function parseRedisUrl(redisUrl: string): RedisOptions {
  const url = new URL(redisUrl);
  return {
    host: url.hostname,
    port: Number(url.port || 6379),
    username: url.username || undefined,
    password: url.password || undefined
  };
}

export function placementConveyorJobId(attemptId: string) {
  return `placement-conveyor-${attemptId}`;
}

export function fulfillmentWorkJobId(workRef: string) {
  if (!/^[A-Za-z0-9_-]{1,160}$/u.test(workRef)) throw new Error("workRef must be a bounded opaque identifier");
  return `placement-fulfillment-${workRef}`;
}

export function adapterFactoryWorkJobId(batchId: string) {
  if (!/^[A-Za-z0-9_-]{1,160}$/u.test(batchId)) throw new Error("batchId must be a bounded opaque identifier");
  return `adapter-factory-${batchId}`;
}

@Injectable()
export class QueueService implements OnModuleDestroy {
  readonly sprint500BatchQueue: Queue<Sprint500BatchQueueData>;
  readonly placementConveyorQueue: Queue<PlacementConveyorWorkQueueData>;
  readonly fulfillmentWorkQueue: Queue<FulfillmentWorkQueueData>;
  readonly adapterFactoryWorkQueue: Queue<AdapterFactoryWorkQueueData>;
  constructor(
    config: ConfigService,
    private readonly scaling: ScalingService
  ) {
    this.sprint500BatchQueue = new Queue<Sprint500BatchQueueData>(SPRINT500_BATCH_QUEUE_NAME, {
      connection: parseRedisUrl(config.get<string>("REDIS_URL", "redis://localhost:6379"))
    });
    this.placementConveyorQueue = new Queue<PlacementConveyorWorkQueueData>(PLACEMENT_CONVEYOR_WORK_QUEUE_NAME, {
      connection: parseRedisUrl(config.get<string>("REDIS_URL", "redis://localhost:6379"))
    });
    this.fulfillmentWorkQueue = new Queue<FulfillmentWorkQueueData>(FULFILLMENT_WORK_QUEUE_NAME, {
      connection: parseRedisUrl(config.get<string>("REDIS_URL", "redis://localhost:6379"))
    });
    this.adapterFactoryWorkQueue = new Queue<AdapterFactoryWorkQueueData>(ADAPTER_FACTORY_WORK_QUEUE_NAME, {
      connection: parseRedisUrl(config.get<string>("REDIS_URL", "redis://localhost:6379"))
    });
  }

  async getCanonicalQueueSnapshot() {
    const entries = await Promise.all([
      [SPRINT500_BATCH_QUEUE_NAME, this.sprint500BatchQueue] as const,
      [PLACEMENT_CONVEYOR_WORK_QUEUE_NAME, this.placementConveyorQueue] as const,
      [FULFILLMENT_WORK_QUEUE_NAME, this.fulfillmentWorkQueue] as const,
      [ADAPTER_FACTORY_WORK_QUEUE_NAME, this.adapterFactoryWorkQueue] as const,
    ].map(async ([name, queue]) => {
      const counts = await queue.getJobCounts("waiting", "delayed", "prioritized", "active", "failed");
      return [name, counts] as const;
    }));
    return Object.fromEntries(entries);
  }

  async getCanonicalQueueHealth(plannedJobs = 0) {
    const queues = await this.getCanonicalQueueSnapshot();
    const counts = [queues[PLACEMENT_CONVEYOR_WORK_QUEUE_NAME], queues[FULFILLMENT_WORK_QUEUE_NAME]];
    const snapshot = {
      waitingJobs: counts.reduce((total, queue) => total + (queue.waiting ?? 0) + (queue.delayed ?? 0) + (queue.prioritized ?? 0), 0),
      activeJobs: counts.reduce((total, queue) => total + (queue.active ?? 0), 0),
      queues,
    };
    const policy = this.scaling.getPolicy();
    return {
      policy,
      snapshot,
      admission: this.scaling.resolveQueueAdmission({
        waitingJobs: snapshot.waitingJobs,
        activeJobs: snapshot.activeJobs,
        plannedJobs,
      }),
    };
  }

  async assertCanAcceptPlacementJobs(_plannedJobs: number) {
    this.assertLegacyPlacementQueueEnabled();
  }

  async addPlacementJob(_jobId: string, _options?: JobsOptions) {
    this.assertLegacyPlacementQueueEnabled();
  }

  legacyPlacementQueueEnabled() {
    return false;
  }

  private assertLegacyPlacementQueueEnabled() {
    throw new ServiceUnavailableException({
      message: "Legacy placement execution is retired; use the canonical placement engine",
      code: LEGACY_PLACEMENT_EXECUTION_RETIRED,
    });
  }

  async addSprint500BatchJob(data: Sprint500BatchQueueData, jobId: string) {
    return this.sprint500BatchQueue.add(SPRINT500_BATCH_QUEUE_JOB_NAME, data, {
      jobId,
      attempts: 1,
      removeOnComplete: false,
      removeOnFail: false
    });
  }

  async addFulfillmentWorkJob(workRef: string) {
    const jobId = fulfillmentWorkJobId(workRef);
    const existing = await this.fulfillmentWorkQueue.getJob(jobId);
    if (existing && ["completed", "failed"].includes(await existing.getState())) await existing.remove();
    return this.fulfillmentWorkQueue.add(FULFILLMENT_WORK_QUEUE_JOB_NAME, { workRef }, {
      jobId,
      attempts: 1,
      removeOnComplete: true,
      removeOnFail: false
    });
  }

  async addPlacementConveyorJob(conveyorId: string, attemptId: string) {
    const jobId = placementConveyorJobId(attemptId);
    const legacy = await this.sprint500BatchQueue.getJob(jobId);
    if (legacy) {
      const state = await legacy.getState();
      if (!["completed", "failed"].includes(state)) return legacy;
      await legacy.remove();
    }
    const existing = await this.placementConveyorQueue.getJob(jobId);
    if (existing && ["completed", "failed"].includes(await existing.getState())) await existing.remove();
    return this.placementConveyorQueue.add(PLACEMENT_CONVEYOR_WORK_QUEUE_JOB_NAME, {
      conveyorId,
      attemptId
    }, {
      jobId,
      attempts: 3,
      // The parent lease is renewed by progressing fulfillment checkpoints.
      // Redelivery still waits one lease window so a live owner is never
      // mistaken for a crashed one; the immutable attempt max-age is separate.
      backoff: { type: "exponential", delay: 240_000 },
      removeOnComplete: true,
      removeOnFail: false
    });
  }

  async addAdapterFactoryWorkJob(batchId: string) {
    const jobId = adapterFactoryWorkJobId(batchId);
    const existing = await this.adapterFactoryWorkQueue.getJob(jobId);
    if (existing && ["completed", "failed"].includes(await existing.getState())) await existing.remove();
    return this.adapterFactoryWorkQueue.add(ADAPTER_FACTORY_WORK_QUEUE_JOB_NAME, { batchId }, {
      jobId,
      attempts: 2,
      backoff: { type: "fixed", delay: 15_000 },
      removeOnComplete: true,
      removeOnFail: false,
    });
  }

  async adapterFactoryWorkJobState(batchId: string) {
    const existing = await this.adapterFactoryWorkQueue.getJob(adapterFactoryWorkJobId(batchId));
    return existing ? existing.getState() : null;
  }

  async listSprint500ScanBatchJobs(requestedByUserId: string | null | undefined, limit = 10): Promise<Sprint500ScanBatchSummary[]> {
    const boundedLimit = Number.isFinite(limit)
      ? Math.min(25, Math.max(1, Math.trunc(limit)))
      : 10;
    const jobs = await this.sprint500BatchQueue.getJobs(
      ["active", "waiting", "delayed", "completed", "failed"],
      0,
      124,
      false
    );
    const selected = jobs
      .filter((job) =>
        job.data.kind === "scan" &&
        (!requestedByUserId || job.data.requestedByUserId === requestedByUserId)
      )
      .sort((left, right) => right.timestamp - left.timestamp)
      .slice(0, boundedLimit);

    return Promise.all(selected.map(async (job) => {
      if (job.data.kind !== "scan") throw new Error("Unexpected sprint500 batch kind");
      const data = job.data;
      const state = sprint500ScanBatchState(await job.getState());
      const result = valueRecord(job.returnvalue);
      const progress = valueRecord(job.progress);
      const stats = sprint500ScanStats(
        valueRecord(result?.stats) ?? progress,
        data.batchSize
      );
      return {
        batchId: String(job.id ?? ""),
        state,
        domains: data.domains,
        batchSize: data.batchSize,
        requestedAt: data.requestedAt,
        startedAt: job.processedOn ? new Date(job.processedOn).toISOString() : null,
        finishedAt: job.finishedOn ? new Date(job.finishedOn).toISOString() : null,
        retryTechnicalOnly: data.retryTechnicalOnly === true,
        stats,
        failedReason: job.failedReason || null
      };
    }));
  }

  async listSprint500PlacementScanBatchJobs(
    requestedByUserId: string | null | undefined,
    limit = 10
  ): Promise<Sprint500PlacementScanBatchSummary[]> {
    const boundedLimit = Number.isFinite(limit)
      ? Math.min(25, Math.max(1, Math.trunc(limit)))
      : 10;
    const jobs = await this.sprint500BatchQueue.getJobs(
      ["active", "waiting", "delayed", "completed", "failed"],
      0,
      124,
      false
    );
    const selected = jobs
      .filter((job) =>
        job.data.kind === "placement_scan" &&
        (!requestedByUserId || job.data.requestedByUserId === requestedByUserId)
      )
      .sort((left, right) => right.timestamp - left.timestamp)
      .slice(0, boundedLimit);

    return Promise.all(selected.map(async (job) => {
      if (job.data.kind !== "placement_scan") throw new Error("Unexpected sprint500 batch kind");
      const data = job.data;
      const state = sprint500ScanBatchState(await job.getState());
      const result = valueRecord(job.returnvalue);
      const progress = valueRecord(job.progress);
      return {
        batchId: String(job.id ?? ""),
        state,
        domains: data.domains,
        batchSize: data.batchSize,
        requestedAt: data.requestedAt,
        startedAt: job.processedOn ? new Date(job.processedOn).toISOString() : null,
        finishedAt: job.finishedOn ? new Date(job.finishedOn).toISOString() : null,
        stats: sprint500PlacementScanStats(valueRecord(result?.stats) ?? progress, data.batchSize),
        failedReason: job.failedReason || null
      };
    }));
  }

  async onModuleDestroy() {
    await Promise.all([
      this.sprint500BatchQueue.close(),
      this.placementConveyorQueue.close(),
      this.fulfillmentWorkQueue.close(),
      this.adapterFactoryWorkQueue.close()
    ]);
  }
}

function sprint500ScanBatchState(input: string): Sprint500ScanBatchState {
  if (input === "active") return "scanning";
  if (input === "completed") return "completed";
  if (input === "failed") return "failed";
  return "queued";
}

export function sprint500ScanStats(input: Record<string, unknown> | null, total: number): Sprint500ScanBatchStats {
  return {
    total,
    processed: numericValue(input?.processed) ?? 0,
    detected: numericValue(input?.detected) ?? 0,
    readyNoCaptcha: numericValue(input?.readyNoCaptcha) ?? 0,
    readyWithCaptcha: numericValue(input?.readyWithCaptcha) ?? 0,
    deferred: numericValue(input?.deferred) ?? 0,
    failed: numericValue(input?.failed) ?? 0,
    retryableFailed: numericValue(input?.retryableFailed) ?? 0,
    proxyUnavailable: input?.proxyUnavailable === true,
    directAttempts: numericValue(input?.directAttempts) ?? 0,
    proxyFallbackAttempts: numericValue(input?.proxyFallbackAttempts) ?? 0,
    proxyFallbackSkipped: numericValue(input?.proxyFallbackSkipped) ?? 0,
    directRouteAttempts: numericValue(input?.directRouteAttempts) ?? 0,
    proxyRouteAttempts: numericValue(input?.proxyRouteAttempts) ?? 0,
    byReason: stringNumberRecord(input?.byReason),
    totalDurationMs: numericValue(input?.totalDurationMs) ?? 0
  };
}

export function sprint500PlacementScanStats(
  input: Record<string, unknown> | null,
  total: number
): Sprint500PlacementScanBatchStats {
  return {
    total,
    processed: numericValue(input?.processed) ?? 0,
    opportunitiesFound: numericValue(input?.opportunitiesFound) ?? 0,
    withCaptcha: numericValue(input?.withCaptcha) ?? 0,
    readyDirect: numericValue(input?.readyDirect) ?? 0,
    accountRequired: numericValue(input?.accountRequired) ?? 0,
    candidateFound: numericValue(input?.candidateFound) ?? 0,
    noSurface: numericValue(input?.noSurface) ?? 0,
    deferred: numericValue(input?.deferred) ?? 0,
    failed: numericValue(input?.failed) ?? 0,
    retryableFailed: numericValue(input?.retryableFailed) ?? 0,
    proxyUnavailable: input?.proxyUnavailable === true,
    directAttempts: numericValue(input?.directAttempts) ?? 0,
    proxyFallbackAttempts: numericValue(input?.proxyFallbackAttempts) ?? 0,
    proxyFallbackSkipped: numericValue(input?.proxyFallbackSkipped) ?? 0,
    directRouteAttempts: numericValue(input?.directRouteAttempts) ?? 0,
    proxyRouteAttempts: numericValue(input?.proxyRouteAttempts) ?? 0,
    byReason: stringNumberRecord(input?.byReason),
    byPlacementType: stringNumberRecord(input?.byPlacementType),
    totalDurationMs: numericValue(input?.totalDurationMs) ?? 0
  };
}

function valueRecord(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input)
    ? input as Record<string, unknown>
    : null;
}

function numericValue(input: unknown) {
  return typeof input === "number" && Number.isFinite(input) ? input : null;
}

function stringNumberRecord(input: unknown) {
  const source = valueRecord(input);
  if (!source) return {};
  return Object.fromEntries(
    Object.entries(source)
      .filter((entry): entry is [string, number] => typeof entry[1] === "number" && Number.isFinite(entry[1]))
      .slice(0, 50)
  );
}
