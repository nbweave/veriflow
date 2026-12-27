import { Module } from "@nestjs/common";
import { CrowdApprovalMaintenanceService } from "./crowd-approval-maintenance.service";
import { CrowdPlacementController } from "./crowd-placement.controller";
import { CrowdPlacementService } from "./crowd-placement.service";
import { CrowdDispatchService } from "./crowd-dispatch.service";
import { CrowdVnextDispatchService } from "./crowd-vnext-dispatch.service";
import { PlatformModule } from "../platform/platform.module";

@Module({
  imports: [PlatformModule],
  controllers: [CrowdPlacementController],
  providers: [CrowdPlacementService, CrowdDispatchService, CrowdVnextDispatchService, CrowdApprovalMaintenanceService],
  exports: [CrowdPlacementService, CrowdDispatchService]
})
export class CrowdPlacementModule {}
