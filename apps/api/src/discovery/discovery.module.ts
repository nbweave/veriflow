import { Module } from "@nestjs/common";
import { SitesModule } from "../sites/sites.module";
import { DiscoveryController } from "./discovery.controller";
import { DiscoveryQueueService } from "./discovery-queue.service";
import { DiscoveryService } from "./discovery.service";
import { PublicRegistrationDiscoverySchedulerService } from "./public-registration-discovery-scheduler.service";

@Module({
  imports: [SitesModule],
  controllers: [DiscoveryController],
  providers: [DiscoveryService, DiscoveryQueueService, PublicRegistrationDiscoverySchedulerService],
  exports: [DiscoveryService, DiscoveryQueueService]
})
export class DiscoveryModule {}
