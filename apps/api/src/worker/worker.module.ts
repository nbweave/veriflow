import { Module } from "@nestjs/common";
import { PlatformModule } from "../platform/platform.module";
import { Sprint500PlacementService } from "./sprint500-placement.service";
import { Sprint500RegistrationService } from "./sprint500-registration.service";
import { WorkerController } from "./worker.controller";
import { WorkerTokenGuard } from "./worker-token.guard";
import { PlatformPlacementFulfillmentWorkerController } from "../platform/platform-placement-fulfillment-worker.controller";

@Module({
  imports: [PlatformModule],
  controllers: [WorkerController, PlatformPlacementFulfillmentWorkerController],
  providers: [Sprint500RegistrationService, Sprint500PlacementService, WorkerTokenGuard]
})
export class WorkerModule {}
