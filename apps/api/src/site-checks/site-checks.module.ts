import { Module } from "@nestjs/common";
import { SiteChecksController } from "./site-checks.controller";
import { SiteChecksService } from "./site-checks.service";

@Module({
  controllers: [SiteChecksController],
  providers: [SiteChecksService]
})
export class SiteChecksModule {}
