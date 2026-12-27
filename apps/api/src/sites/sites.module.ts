import { Module } from "@nestjs/common";
import { PlacementsModule } from "../placements/placements.module";
import { SitesController } from "./sites.controller";
import { SitesService } from "./sites.service";
import { ScenarioRecipeLearner } from "./scenario-recipe-learner";
import { SiteLearningRunnerService } from "./site-learning-runner.service";
import { SiteLearningService } from "./site-learning.service";
import { SitePermissionEvidenceIntakeService } from "./site-permission-evidence-intake.service";
import { AuthorizedSiteOnboardingService } from "./authorized-site-onboarding.service";
import { ManagedCmsRuntimeService } from "./managed-cms-runtime.service";
import { ManagedCmsProbeSchedulerService } from "./managed-cms-probe-scheduler.service";
import { SiteOwnershipChallengeService } from "./site-ownership-challenge.service";
import { CmsCanaryRunService } from "./cms-canary-run.service";
import { CmsCanaryRunSchedulerService } from "./cms-canary-run-scheduler.service";
import { Sprint500OperatorService } from "./sprint500-operator.service";

@Module({
  imports: [PlacementsModule],
  controllers: [SitesController],
  providers: [
    SitesService,
    ScenarioRecipeLearner,
    SiteLearningService,
    SiteLearningRunnerService,
    SitePermissionEvidenceIntakeService,
    AuthorizedSiteOnboardingService,
    SiteOwnershipChallengeService,
    ManagedCmsRuntimeService,
    ManagedCmsProbeSchedulerService,
    CmsCanaryRunService,
    CmsCanaryRunSchedulerService,
    Sprint500OperatorService
  ],
  exports: [SitesService, SiteLearningService, SitePermissionEvidenceIntakeService, AuthorizedSiteOnboardingService, SiteOwnershipChallengeService, ManagedCmsRuntimeService, CmsCanaryRunService]
})
export class SitesModule {}
