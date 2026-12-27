import { Module } from "@nestjs/common";
import { JobsController } from "./jobs.controller";
import { JobsService } from "./jobs.service";
import { StaleJobRecoveryService } from "./stale-job-recovery.service";

@Module({
  controllers: [JobsController],
  providers: [JobsService, StaleJobRecoveryService],
  exports: [JobsService]
})
export class JobsModule {}
