import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { PrismaService } from "../prisma/prisma.service";
import { recoverStaleJobs } from "./stale-job-recovery-runner";

@Injectable()
export class StaleJobRecoveryService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(StaleJobRecoveryService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService
  ) {}

  onModuleInit() {
    if (this.config.get<string>("STALE_JOBS_RECOVERY_ENABLED", "true") === "false") return;
    const intervalMs = Number(this.config.get<string>("STALE_JOBS_RECOVERY_INTERVAL_MS", "60000"));
    if (!Number.isFinite(intervalMs) || intervalMs < 10_000) {
      this.logger.warn("STALE_JOBS_RECOVERY_INTERVAL_MS is below 10000ms or invalid; using 60000ms");
    }
    const safeIntervalMs = Number.isFinite(intervalMs) && intervalMs >= 10_000 ? intervalMs : 60_000;
    this.timer = setInterval(() => void this.recover(), safeIntervalMs);
    this.timer.unref?.();
    void this.recover();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async recoverNow() {
    if (this.running) return { dryRun: false, runningJobs: 0, retryingJobs: 0, queuedJobs: 0, orphanedEmailsReleased: 0, recovered: [] };
    this.running = true;
    try {
      return await this.runRecovery();
    } finally {
      this.running = false;
    }
  }

  private async recover() {
    if (this.running) return;
    this.running = true;
    try {
      const result = await this.runRecovery();
      if (result.recovered.length > 0) {
        this.logger.warn(`Recovered ${result.recovered.length} stale running jobs`);
      }
    } catch (error) {
      this.logger.error(error instanceof Error ? error.message : String(error));
    } finally {
      this.running = false;
    }
  }

  private runRecovery() {
    const retryDelayMs = Number(this.config.get<string>("STALE_JOBS_RETRY_DELAY_MS", "10000"));
    const queuedRecoveryMaxAttempts = Number(this.config.get<string>("STALE_QUEUED_JOB_MAX_REQUEUES", "10"));
    const retryingRecoveryMaxAttempts = Number(this.config.get<string>("STALE_RETRYING_JOB_MAX_REQUEUES", "10"));
    const queuedRecoveryWindowMs = Number(this.config.get<string>("STALE_QUEUED_JOB_RECOVERY_WINDOW_MS", "86400000"));
    return recoverStaleJobs(
      this.prisma,
      async () => { throw new Error("LEGACY_PLACEMENT_EXECUTION_RETIRED"); },
      {
        allowRequeue: false,
        retryDelayMs: Number.isFinite(retryDelayMs) ? retryDelayMs : 10_000,
        queuedRecoveryMaxAttempts: Number.isFinite(queuedRecoveryMaxAttempts) && queuedRecoveryMaxAttempts > 0
          ? Math.floor(queuedRecoveryMaxAttempts)
          : 10,
        queuedRecoveryWindowMs: Number.isFinite(queuedRecoveryWindowMs) && queuedRecoveryWindowMs > 0
          ? queuedRecoveryWindowMs
          : 86_400_000,
        retryingRecoveryMaxAttempts: Number.isFinite(retryingRecoveryMaxAttempts) && retryingRecoveryMaxAttempts > 0
          ? Math.floor(retryingRecoveryMaxAttempts)
          : 10,
      }
    );
  }
}
