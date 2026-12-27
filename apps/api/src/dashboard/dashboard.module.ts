import { Module } from "@nestjs/common";
import { PlacementsModule } from "../placements/placements.module";
import { DashboardController } from "./dashboard.controller";
import { DashboardService } from "./dashboard.service";

@Module({
  imports: [PlacementsModule],
  controllers: [DashboardController],
  providers: [DashboardService]
})
export class DashboardModule {}
