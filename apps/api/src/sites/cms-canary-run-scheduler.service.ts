import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { CmsCanaryRunService } from "./cms-canary-run.service";

@Injectable()
export class CmsCanaryRunSchedulerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CmsCanaryRunSchedulerService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private readonly config: ConfigService, private readonly runs: CmsCanaryRunService) {}

  onModuleInit() {
    if (this.config.get<string>("CMS_CANARY_RUN_SCHEDULER_ENABLED", "false") !== "true") return;
    const interval = this.readInteger("CMS_CANARY_RUN_SCHEDULER_INTERVAL_MS", 10_000, 5_000, 300_000);
    this.timer = setInterval(() => void this.runCycle(), interval);
    this.timer.unref?.();
    if (this.config.get<string>("CMS_CANARY_RUN_SCHEDULER_RUN_ON_START", "false") === "true") void this.runCycle();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  async runCycle() {
    if (this.running) return;
    this.running = true;
    try {
      const results = await this.runs.runAutomationCycle(
        this.readInteger("CMS_CANARY_RUN_SCHEDULER_LIMIT", 10, 1, 20)
      );
      if (results.length) this.logger.log(`CMS canary run cycle reconciled ${results.length} run(s)`);
    } catch (error) {
      this.logger.warn(`CMS canary run cycle failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.running = false;
    }
  }

  private readInteger(name: string, fallback: number, minimum: number, maximum: number) {
    const value = Number(this.config.get<string>(name, String(fallback)));
    return Number.isInteger(value) && value >= minimum && value <= maximum ? value : fallback;
  }
}
