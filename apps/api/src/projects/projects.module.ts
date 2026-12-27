import { Module } from "@nestjs/common";
import { CrowdPlacementModule } from "../crowd-placement/crowd-placement.module";
import { PlatformModule } from "../platform/platform.module";
import { PlacementsModule } from "../placements/placements.module";
import { ProjectExecutionReconciliationService } from "./project-execution-reconciliation.service";
import { ProjectsController } from "./projects.controller";
import { ProjectsService } from "./projects.service";
import { ProjectDomainBatchSchedulerService } from "./project-domain-batch-scheduler.service";
import { PlacementPoolService } from "./placement-pool.service";
import { PlacementPoolController } from "./placement-pool.controller";

@Module({
  imports: [CrowdPlacementModule, PlatformModule, PlacementsModule],
  controllers: [ProjectsController, PlacementPoolController],
  providers: [ProjectsService, ProjectExecutionReconciliationService, ProjectDomainBatchSchedulerService, PlacementPoolService],
  exports: [ProjectsService]
})
export class ProjectsModule {}
