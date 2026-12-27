import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { ManagedCmsRuntimeService } from "./managed-cms-runtime.service";

@Injectable()
export class ManagedCmsProbeSchedulerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ManagedCmsProbeSchedulerService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly config: ConfigService,
    private readonly managedCms: ManagedCmsRuntimeService
  ) {}

  onModuleInit() {
    if (!this.enabled()) return;
    this.timer = setInterval(() => void this.runScheduledProbes(), this.intervalMs());
    this.timer.unref?.();
    if (this.config.get<string>("CMS_PROBE_SCHEDULER_RUN_ON_START", "false") === "true") {
      void this.runScheduledProbes();
    }
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async runScheduledProbes() {
    if (this.running) return;
    this.running = true;
    try {
      const result = await this.managedCms.probeDue({
        limit: this.readInteger("CMS_PROBE_SCHEDULER_LIMIT", 100, 1, 500),
        concurrency: this.readInteger("CMS_PROBE_SCHEDULER_CONCURRENCY", 5, 1, 20)
      });
      if (result.selected) {
        this.logger.log(`Scheduled CMS probes: selected=${result.selected} succeeded=${result.succeeded} failed=${result.failed}`);
      }
    } catch (error) {
      this.logger.warn(`Scheduled CMS probes failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.running = false;
    }
  }

  private enabled() {
    return this.config.get<string>("CMS_PROBE_SCHEDULER_ENABLED", "false") === "true";
  }

  private intervalMs() {
    return this.readInteger("CMS_PROBE_SCHEDULER_INTERVAL_MS", 3_600_000, 60_000, 86_400_000);
  }

  private readInteger(name: string, fallback: number, minimum: number, maximum: number) {
    const value = Number(this.config.get<string>(name, String(fallback)));
    return Number.isInteger(value) && value >= minimum && value <= maximum ? value : fallback;
  }
}
