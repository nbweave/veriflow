import { Module } from "@nestjs/common";
import { IntegrationChecksService } from "./integration-checks.service";
import { SettingsController } from "./settings.controller";
import { SettingsService } from "./settings.service";

@Module({
  controllers: [SettingsController],
  providers: [SettingsService, IntegrationChecksService]
})
export class SettingsModule {}
