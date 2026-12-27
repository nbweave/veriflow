import { Module } from "@nestjs/common";
import { PlacementsController } from "./placements.controller";
import { PlacementReadService } from "./placement-read.service";
import { PlacementsService } from "./placements.service";

@Module({
  controllers: [PlacementsController],
  providers: [PlacementReadService, PlacementsService],
  exports: [PlacementReadService, PlacementsService]
})
export class PlacementsModule {}
