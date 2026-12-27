import { Module } from "@nestjs/common";
import { ConfigModule } from "@nestjs/config";
import { AuthModule } from "./auth/auth.module";
import { ArtifactsModule } from "./artifacts/artifacts.module";
import { DashboardModule } from "./dashboard/dashboard.module";
import { DiscoveryModule } from "./discovery/discovery.module";
import { ErrorsModule } from "./errors/errors.module";
import { EmailsModule } from "./emails/emails.module";
import { JobsModule } from "./jobs/jobs.module";
import { PlacementsModule } from "./placements/placements.module";
import { ProxiesModule } from "./proxies/proxies.module";
import { PrismaModule } from "./prisma/prisma.module";
import { ProjectsModule } from "./projects/projects.module";
import { ReportsModule } from "./reports/reports.module";
import { SiteChecksModule } from "./site-checks/site-checks.module";
import { SitesModule } from "./sites/sites.module";
import { WorkerModule } from "./worker/worker.module";
import { SettingsModule } from "./config/settings.module";
import { CommonModule } from "./common/common.module";
import { CrowdPlacementModule } from "./crowd-placement/crowd-placement.module";
import { HealthController } from "./health.controller";
import { validatePlatformConfiguration } from "./platform/platform-flags";
import { PlatformModule } from "./platform/platform.module";

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, validate: validatePlatformConfiguration }),
    PlatformModule,
    PrismaModule,
    CommonModule,
    CrowdPlacementModule,
    ArtifactsModule,
    AuthModule,
    DashboardModule,
    DiscoveryModule,
    ProjectsModule,
    SitesModule,
    JobsModule,
    WorkerModule,
    PlacementsModule,
    ErrorsModule,
    ProxiesModule,
    EmailsModule,
    ReportsModule,
    SiteChecksModule,
    SettingsModule
  ],
  controllers: [HealthController],
  providers: []
})
export class AppModule {}
