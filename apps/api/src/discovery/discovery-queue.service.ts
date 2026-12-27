import { BadRequestException, Injectable, Logger, OnModuleDestroy, OnModuleInit, ServiceUnavailableException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { DiscoveryRunStatus } from "@prisma/client";
import { Job, Queue, Worker, type RedisOptions } from "bullmq";
import { PrismaService } from "../prisma/prisma.service";
import { DiscoveryService, type RunAhrefsDto } from "./discovery.service";
import { discoveryRunJobId, legacyDiscoveryRunJobIds, lockDiscoveryRunLease } from "./discovery-run-lease";

export type DiscoveryJobName = "run" | "retry" | "ahrefs";

export interface DiscoveryJobData {
  runId: string;
  restartFailedRun?: boolean;
  ahrefs?: RunAhrefsDto;
}

const QUEUE_NAME = "discovery";
const QUEUE_COMMIT_BARRIER_DELAY_MS = 5 * 60_000;

@Injectable()
export class DiscoveryQueueService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DiscoveryQueueService.name);
  private readonly connection: RedisOptions;
  private readonly queue: Queue<DiscoveryJobData>;
  private worker?: Worker<DiscoveryJobData>;

  constructor(
    config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly discovery: DiscoveryService
  ) {
    this.connection = parseRedisUrl(config.get<string>("REDIS_URL", "redis://localhost:6379"));
    this.queue = new Queue<DiscoveryJobData>(QUEUE_NAME, { connection: this.connection });
    this.workerConcurrency = readPositiveInteger(config.get<string>("DISCOVERY_WORKER_CONCURRENCY", "1"), 1, 10);
  }

  private readonly workerConcurrency: number;
  private readonly enabled = true;

  onModuleInit() {
    this.worker = new Worker<DiscoveryJobData>(QUEUE_NAME, (job) => this.process(job), {
      connection: this.connection,
      concurrency: this.workerConcurrency
    });
    this.worker.on("failed", (job, error) => {
      this.logger.error(`Discovery queue job ${job?.id ?? "unknown"} failed: ${error.message}`);
    });
  }

  async enqueueRun(runId: string) {
    return this.enqueue("run", runId, { runId });
  }

  async enqueueRetry(runId: string) {
    return this.enqueue("retry", runId, { runId });
  }

  async enqueueAhrefs(runId: string, input: RunAhrefsDto = {}) {
    const ahrefs = await this.discovery.validateAhrefsRequest(runId, input);
    return this.enqueue("ahrefs", runId, { runId, ahrefs });
  }

  async cancelRun(runId: string) {
    const run = await this.discovery.cancelRun(runId);
    await Promise.all([
      discoveryRunJobId(runId),
      ...legacyDiscoveryRunJobIds(runId)
    ].map((id) => this.removeWaitingJob(id)));
    return run;
  }

  async getSnapshot() {
    const counts = await this.queue.getJobCounts("waiting", "delayed", "prioritized", "active", "failed");
    return {
      enabled: this.enabled,
      workerConcurrency: this.workerConcurrency,
      counts
    };
  }

  async getRunJobState(runId: string) {
    for (const id of [discoveryRunJobId(runId), ...legacyDiscoveryRunJobIds(runId)]) {
      const job = await this.queue.getJob(id);
      if (job) return job.getState();
    }
    return "missing";
  }

  async onModuleDestroy() {
    await this.worker?.close();
    await this.queue.close();
  }

  private async enqueue(name: DiscoveryJobName, runId: string, data: DiscoveryJobData) {
    const id = discoveryRunJobId(runId);
    let addedJob: Job<DiscoveryJobData> | undefined;
    let queued: { id: string; action: DiscoveryJobName; alreadyQueued: boolean };

    try {
      queued = await this.prisma.$transaction(async (tx) => {
        await lockDiscoveryRunLease(tx, runId);
        const run = await tx.discoveryRun.findUnique({ where: { id: runId } });
        if (!run) throw new BadRequestException("Discovery run not found");
        if (run.status === DiscoveryRunStatus.running) throw new BadRequestException("Discovery run is already running");
        if (run.status === DiscoveryRunStatus.cancelled) throw new BadRequestException("Cancelled discovery run cannot be queued");
        if (name === "run" && run.status !== DiscoveryRunStatus.draft && run.status !== DiscoveryRunStatus.queued) {
          throw new BadRequestException("Only a draft discovery run can be started; use the repeat endpoint for a terminal run");
        }
        if (name !== "run" && run.status === DiscoveryRunStatus.draft) {
          throw new BadRequestException("A draft discovery run must be started before post-processing can be queued");
        }

        for (const existingId of [id, ...legacyDiscoveryRunJobIds(runId)]) {
          const existing = await this.queue.getJob(existingId);
          if (!existing) continue;
          const state = await existing.getState();
          if (["waiting", "delayed", "prioritized", "active"].includes(state)) {
            if (run.status !== DiscoveryRunStatus.queued) {
              const transition = await tx.discoveryRun.updateMany({
                where: { id: runId, status: run.status },
                data: { status: DiscoveryRunStatus.queued, error: null }
              });
              if (transition.count !== 1) throw new BadRequestException("Discovery run state changed before it could be queued");
            }
            return {
              id: existingId,
              action: isDiscoveryJobName(existing.name) ? existing.name : name,
              alreadyQueued: true
            };
          }
          await existing.remove();
        }

        const transition = await tx.discoveryRun.updateMany({
          where: { id: runId, status: run.status },
          data: {
            status: DiscoveryRunStatus.queued,
            error: null,
            startedAt: null,
            completedAt: null
          }
        });
        if (transition.count !== 1) throw new BadRequestException("Discovery run state changed before it could be queued");

        const jobData = name === "retry"
          ? { ...data, restartFailedRun: run.status === DiscoveryRunStatus.failed }
          : data;
        addedJob = await this.queue.add(name, jobData, {
          jobId: id,
          // A new job cannot run before the database transaction commits.
          // The barrier is promoted immediately after commit; if this process
          // crashes in that gap, BullMQ releases it after the bounded delay.
          delay: QUEUE_COMMIT_BARRIER_DELAY_MS,
          // Provider retries own the bounded Ahrefs POST budget. Retrying the
          // whole BullMQ job would multiply that budget and duplicate writes.
          attempts: name === "ahrefs" ? 1 : 3,
          backoff: { type: "exponential", delay: 5_000 },
          removeOnComplete: true,
          removeOnFail: false
        });
        return { id, action: name, alreadyQueued: false };
      });
    } catch (error) {
      if (addedJob) await addedJob.remove().catch(() => undefined);
      if (error instanceof BadRequestException) throw error;
      throw new ServiceUnavailableException("Discovery queue is unavailable; the run was not queued");
    }
    if (addedJob) {
      await addedJob.promote().catch((error) => {
        this.logger.warn(`Discovery queue commit barrier for ${id} will release after its delay: ${error instanceof Error ? error.message : "unknown_error"}`);
      });
    }
    return this.buildQueuedResponse(runId, queued.id, queued.action, queued.alreadyQueued);
  }

  private async process(job: Job<DiscoveryJobData>) {
    return processDiscoveryQueueJob(this.discovery, job.name, job.data);
  }

  private async buildQueuedResponse(runId: string, id: string, action: DiscoveryJobName, alreadyQueued: boolean) {
    const run = await this.discovery.getRun(runId);
    return {
      ...run,
      queue: {
        enqueued: true,
        jobId: id,
        action,
        alreadyQueued
      }
    };
  }

  private async removeWaitingJob(id: string) {
    const job = await this.queue.getJob(id).catch(() => undefined);
    if (!job) return;
    const state = await job.getState().catch(() => "unknown");
    if (["waiting", "delayed", "prioritized", "failed", "completed"].includes(state)) {
      await job.remove().catch(() => undefined);
    }
  }
}

export async function processDiscoveryQueueJob(
  discovery: Pick<DiscoveryService, "startRun" | "retryFailedRun" | "runQueuedAhrefs">,
  name: string,
  data: DiscoveryJobData
) {
  if (name === "run") return discovery.startRun(data.runId);
  if (name === "retry") return data.restartFailedRun ? discovery.startRun(data.runId) : discovery.retryFailedRun(data.runId);
  if (name === "ahrefs") return discovery.runQueuedAhrefs(data.runId, data.ahrefs ?? {});
  throw new BadRequestException(`Unsupported discovery queue job: ${name}`);
}

function parseRedisUrl(redisUrl: string): RedisOptions {
  const url = new URL(redisUrl);
  return {
    host: url.hostname,
    port: Number(url.port || 6379),
    username: url.username || undefined,
    password: url.password || undefined,
    maxRetriesPerRequest: null
  };
}

function isDiscoveryJobName(value: string): value is DiscoveryJobName {
  return value === "run" || value === "retry" || value === "ahrefs";
}

function readPositiveInteger(input: string | undefined, fallback: number, max: number) {
  const value = Number(input);
  if (!Number.isInteger(value) || value < 1) return fallback;
  return Math.min(value, max);
}
