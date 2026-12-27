import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { PrismaService } from "../prisma/prisma.service";
import { getArtifactRetentionOptionsFromConfig, runArtifactRetention, type ArtifactRetentionPrisma } from "./artifact-retention";

@Injectable()
export class ArtifactRetentionService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ArtifactRetentionService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService
  ) {}

  onModuleInit() {
    if (!this.enabled()) return;
    const intervalMs = this.intervalMs();
    this.timer = setInterval(() => void this.runScheduledRetention(), intervalMs);
    this.timer.unref?.();

    if (this.config.get<string>("ARTIFACT_RETENTION_RUN_ON_START", "true") === "true") {
      void this.runScheduledRetention();
    }
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async runFromConfig() {
    return runArtifactRetention(this.prisma as unknown as ArtifactRetentionPrisma, getArtifactRetentionOptionsFromConfig(this.config));
  }

  private async runScheduledRetention() {
    if (this.running) return;
    this.running = true;
    try {
      const result = await this.runFromConfig();
      if (result.deletedFiles || result.fieldsCleared || result.failedFiles || result.expiredJobDirectoriesSelected) {
        this.logger.log(
          `Artifact retention: selected=${result.selectedRecords} deleted=${result.deletedFiles} cleared=${result.fieldsCleared} failed=${result.failedFiles} expired_job_dirs=${result.expiredJobDirectoriesDeleted} directory_failures=${result.expiredJobDirectoriesFailed}`
        );
      }
    } catch (error) {
      this.logger.warn(`Artifact retention failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.running = false;
    }
  }

  private enabled() {
    return this.config.get<string>("ARTIFACT_RETENTION_ENABLED", "true") === "true";
  }

  private intervalMs() {
    const configured = Number(this.config.get<string>("ARTIFACT_RETENTION_INTERVAL_MS", "86400000"));
    return Number.isFinite(configured) && configured >= 60_000 ? configured : 86_400_000;
  }
}
