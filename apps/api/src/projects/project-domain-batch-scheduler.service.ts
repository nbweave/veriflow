import { Injectable, Logger, type OnModuleInit, type OnModuleDestroy } from "@nestjs/common";
import { ProjectsService } from "./projects.service";

@Injectable()
export class ProjectDomainBatchSchedulerService implements OnModuleInit, OnModuleDestroy {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private readonly logger = new Logger(ProjectDomainBatchSchedulerService.name);
  constructor(private readonly projects: ProjectsService) {}
  onModuleInit() {
    void this.tick();
    this.timer = setInterval(() => void this.tick(), 15_000);
    this.timer.unref();
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }
  async tick() {
    if (this.running) return;
    this.running = true;
    try { await this.projects.reconcileDomainBatches(); }
    catch { this.logger.warn("Domain batch reconciliation deferred"); }
    finally { this.running = false; }
  }
}
