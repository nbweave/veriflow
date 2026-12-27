import { Body, Controller, Get, Headers, HttpCode, Param, Patch, Post, Query, Res, UploadedFile, UseGuards, UseInterceptors } from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { UserRole } from "@prisma/client";
import type { Response } from "express";
import type { AuthenticatedUser } from "../common/authenticated-request";
import { CurrentUser } from "../common/current-user.decorator";
import { JwtAuthGuard } from "../common/jwt-auth.guard";
import { Roles } from "../common/roles.decorator";
import { RolesGuard } from "../common/roles.guard";
import { SINGLE_FILE_UPLOAD_OPTIONS } from "../common/upload-policy";
import {
  SitesService,
  type BulkUpdateSitesDto,
  type ConfirmSitePreparationPlacementDto,
  type ConfirmSitePreparationRegistrationDto,
  type CreateSiteCandidateBatchDto,
  type CreateScenarioSmokeBatchDto,
  type CreateScenarioSmokeDto,
  type DiscoverSitePreparationPlacementDto,
  type PrepareSiteDto,
  type PromotePassedSmokeBatchDto,
  type ReconcileSitePreparationPersistedPlacementDto,
  type SelectSitePreparationPlacementSurfaceDto,
  type UpsertScenarioDto,
  type UpdateSiteDto
} from "./sites.service";
import {
  SiteLearningService,
  type LearningIndividualScenarioDto,
  type LearningPreflightDto,
  type LearningWaveDto,
  type AuthenticatedMappingDto,
  type AuthenticatedMappingWaveDto,
  type AuthenticatedPlacementCanaryDto,
  type RegistrationProbeDto,
  type StagedAdmissionCoordinatorDto
} from "./site-learning.service";
import { SitePermissionEvidenceIntakeService } from "./site-permission-evidence-intake.service";
import type { SitePermissionEvidenceIntakeDto } from "./site-permission-evidence-registry";
import { AuthorizedSiteOnboardingService } from "./authorized-site-onboarding.service";
import type { AuthorizedSiteOnboardingDto } from "./authorized-site-onboarding-registry";
import {
  ManagedCmsRuntimeService,
  type CmsCredentialProbeBatchDto,
  type CmsPublicationCanaryBatchDto,
  type CmsPublicationCanaryDto
} from "./managed-cms-runtime.service";
import {
  SiteOwnershipChallengeService,
  type IssueSiteOwnershipBatchDto,
  type VerifySiteOwnershipBatchDto
} from "./site-ownership-challenge.service";
import {
  CmsCanaryRunService,
  type CmsCanaryRunCreateDto,
  type CmsCanaryRunWriteConfirmationDto
} from "./cms-canary-run.service";
import { Sprint500BatchDto } from "./sprint500-operator.dto";
import { Sprint500OperatorService } from "./sprint500-operator.service";

@UseGuards(JwtAuthGuard, RolesGuard)
@Controller("sites")
export class SitesController {
  constructor(
    private readonly sites: SitesService,
    private readonly learning: SiteLearningService,
    private readonly permissionEvidence: SitePermissionEvidenceIntakeService,
    private readonly authorizedOnboarding: AuthorizedSiteOnboardingService,
    private readonly managedCms: ManagedCmsRuntimeService,
    private readonly ownershipChallenges: SiteOwnershipChallengeService,
    private readonly cmsCanaryRuns: CmsCanaryRunService,
    private readonly sprint500Operator: Sprint500OperatorService
  ) {}

  @Get()
  list(@Query("status") status?: string) {
    return this.sites.list(status);
  }

  @Get("template")
  template(@Res() response: Response) {
    const csv = this.sites.templateCsv();
    response.setHeader("content-type", "text/csv; charset=utf-8");
    response.setHeader("content-disposition", "attachment; filename=site-import-template.csv");
    response.send(csv);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("import")
  @UseInterceptors(FileInterceptor("file", SINGLE_FILE_UPLOAD_OPTIONS))
  import(@UploadedFile() file: Express.Multer.File) {
    return this.sites.importCsv(file);
  }

  @Get("candidates/batches")
  listCandidateBatches() {
    return this.sites.listSiteCandidateBatches();
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Get("sprint500/scan-batches")
  listSprint500ScanBatches(
    @Query("limit") limit: string | undefined,
    @CurrentUser() user: AuthenticatedUser
  ) {
    return this.sprint500Operator.listScanBatches(user.sub, limit ? Number(limit) : undefined);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("sprint500/scan-batch")
  @HttpCode(202)
  queueSprint500ScanBatch(
    @Body() body: Sprint500BatchDto,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @CurrentUser() user: AuthenticatedUser
  ) {
    return this.sprint500Operator.queueScanBatch(body, idempotencyKey, user.sub);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Get("sprint500/placement-scan-batches")
  listSprint500PlacementScanBatches(
    @Query("limit") limit: string | undefined,
    @CurrentUser() user: AuthenticatedUser
  ) {
    return this.sprint500Operator.listPlacementScanBatches(user.sub, limit ? Number(limit) : undefined);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("sprint500/placement-scan-batch")
  @HttpCode(202)
  queueSprint500PlacementScanBatch(
    @Body() body: Sprint500BatchDto,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @CurrentUser() user: AuthenticatedUser
  ) {
    return this.sprint500Operator.queuePlacementScanBatch(body, idempotencyKey, user.sub);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("sprint500/scan-retry-technical")
  @HttpCode(202)
  queueSprint500TechnicalScanRetryBatch(
    @Body() body: Sprint500BatchDto,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @CurrentUser() user: AuthenticatedUser
  ) {
    return this.sprint500Operator.queueTechnicalScanRetryBatch(body, idempotencyKey, user.sub);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("learning/coordinator")
  coordinateStagedAdmission(@Body() body: StagedAdmissionCoordinatorDto) {
    return this.learning.coordinateStagedAdmission(body);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("learning/preflight")
  preflightLearningCandidates(@Body() body: LearningPreflightDto) {
    return this.learning.preflight(body);
  }

  @Get("learning/individual-scenarios")
  listIndividualLearningScenarios(@Query("stage") stage?: string, @Query("limit") limit?: string) {
    return this.learning.listIndividualScenarios({
      stage: numericQuery(stage, 1),
      ...(limit === undefined ? {} : { limit: numericQuery(limit, 25) })
    } satisfies LearningIndividualScenarioDto);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("learning/registration-probes")
  queueRegistrationProbes(@Body() body: RegistrationProbeDto) {
    return this.learning.queueRegistrationProbes(body);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("learning/authenticated-mappings")
  queueAuthenticatedMappings(@Body() body: AuthenticatedMappingDto) {
    return this.learning.queueAuthenticatedMappings(body);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("learning/authenticated-mapping-waves")
  runAuthenticatedMappingWave(@Body() body: AuthenticatedMappingWaveDto) {
    return this.learning.runAuthenticatedMappingWave(body);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("learning/authenticated-placement-canaries")
  queueAuthenticatedPlacementCanary(@Body() body: AuthenticatedPlacementCanaryDto) {
    return this.learning.queueAuthenticatedPlacementCanary(body);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("learning/waves/preview")
  previewLearningWave(@Body() body: LearningWaveDto) {
    return this.learning.preview(body);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("learning/waves")
  createLearningWave(@Body() body: LearningWaveDto) {
    return this.learning.create(body);
  }

  @Get("learning/waves/:id")
  getLearningWave(@Param("id") id: string) {
    return this.learning.getWave(id);
  }

  @Get("learning/waves")
  listLearningWaves() {
    return this.learning.listWaves();
  }

  @Get("learning/patterns")
  listLearningPatterns() {
    return this.learning.listPatterns();
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("learning/patterns/:id/disable")
  disableLearningPattern(@Param("id") id: string) {
    return this.learning.disablePattern(id);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("candidates")
  createCandidateBatch(@Body() body: CreateSiteCandidateBatchDto) {
    return this.sites.createSiteCandidateBatch(body);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("prepare")
  prepareSite(@Body() body: PrepareSiteDto) {
    return this.sites.prepareSite(body);
  }

  @Get(":siteId/preparation")
  getSitePreparation(@Param("siteId") siteId: string) {
    return this.sites.getSitePreparationViewForSite(siteId);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post(":siteId/preparation/confirm-registration")
  confirmSitePreparationRegistration(
    @Param("siteId") siteId: string,
    @Body() body: ConfirmSitePreparationRegistrationDto,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @CurrentUser() user: AuthenticatedUser
  ) {
    return this.sites.confirmSitePreparationRegistration(siteId, body, idempotencyKey, user.sub);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post(":siteId/preparation/retry-registration")
  retrySitePreparationRegistration(
    @Param("siteId") siteId: string,
    @Body() body: ConfirmSitePreparationRegistrationDto,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @CurrentUser() user: AuthenticatedUser
  ) {
    return this.sites.retrySitePreparationRegistration(siteId, body, idempotencyKey, user.sub);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post(":siteId/preparation/cancel-registration")
  cancelSitePreparationRegistration(@Param("siteId") siteId: string) {
    return this.sites.cancelSitePreparationRegistration(siteId);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post(":siteId/preparation/discover-placement")
  discoverSitePreparationPlacement(
    @Param("siteId") siteId: string,
    @Body() body: DiscoverSitePreparationPlacementDto,
    @Headers("idempotency-key") idempotencyKey: string | undefined
  ) {
    return this.sites.discoverSitePreparationPlacement(siteId, body, idempotencyKey);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post(":siteId/preparation/select-placement-surface")
  selectSitePreparationPlacementSurface(
    @Param("siteId") siteId: string,
    @Body() body: SelectSitePreparationPlacementSurfaceDto
  ) {
    return this.sites.selectSitePreparationPlacementSurface(siteId, body);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post(":siteId/preparation/confirm-placement")
  confirmSitePreparationPlacement(
    @Param("siteId") siteId: string,
    @Body() body: ConfirmSitePreparationPlacementDto,
    @Headers("idempotency-key") idempotencyKey: string | undefined
  ) {
    return this.sites.confirmSitePreparationPlacement(siteId, body, idempotencyKey);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post(":siteId/preparation/retry-placement")
  retrySitePreparationPlacement(
    @Param("siteId") siteId: string,
    @Body() body: ConfirmSitePreparationPlacementDto,
    @Headers("idempotency-key") idempotencyKey: string | undefined
  ) {
    return this.sites.retrySitePreparationPlacement(siteId, body, idempotencyKey);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post(":siteId/preparation/reconcile-persisted-placement")
  reconcileSitePreparationPersistedPlacement(
    @Param("siteId") siteId: string,
    @Body() body: ReconcileSitePreparationPersistedPlacementDto,
    @Headers("idempotency-key") idempotencyKey: string | undefined
  ) {
    return this.sites.reconcileSitePreparationPersistedPlacement(siteId, body, idempotencyKey);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post(":siteId/preparation/retry-public-verification")
  retrySitePreparationPublicVerification(
    @Param("siteId") siteId: string,
    @Headers("idempotency-key") idempotencyKey: string | undefined
  ) {
    return this.sites.retrySitePreparationPublicVerification(siteId, idempotencyKey);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post(":siteId/preparation/cancel-placement")
  cancelSitePreparationPlacement(@Param("siteId") siteId: string) {
    return this.sites.cancelSitePreparationPlacement(siteId);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post(":siteId/preparation/promote")
  promoteSitePreparation(@Param("siteId") siteId: string) {
    return this.sites.promoteSitePreparation(siteId);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("candidates/:candidateId/tests")
  queueCandidateTests(@Param("candidateId") candidateId: string) {
    return this.learning.coordinateSingleCandidateAdmission(candidateId);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("candidates/:candidateId/promote")
  promoteCandidate(@Param("candidateId") candidateId: string) {
    return this.sites.promoteSiteCandidate(candidateId);
  }

  @Roles(UserRole.admin)
  @Post("permission-evidence/intake")
  intakePermissionEvidence(
    @Body() body: SitePermissionEvidenceIntakeDto,
    @CurrentUser() user: AuthenticatedUser
  ) {
    return this.permissionEvidence.intake(body, user.sub);
  }

  @Roles(UserRole.admin)
  @Post("authorized-onboarding/intake")
  intakeAuthorizedSites(
    @Body() body: AuthorizedSiteOnboardingDto,
    @CurrentUser() user: AuthenticatedUser
  ) {
    return this.authorizedOnboarding.intake(body, user.sub);
  }

  @Roles(UserRole.admin)
  @Post("ownership-verification/batches")
  issueOwnershipVerificationBatch(
    @Body() body: IssueSiteOwnershipBatchDto,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @CurrentUser() user: AuthenticatedUser
  ) {
    return this.ownershipChallenges.issue(body, idempotencyKey, user.sub);
  }

  @Roles(UserRole.admin)
  @Post("ownership-verification/batches/:id/verify")
  verifyOwnershipVerificationBatch(
    @Param("id") id: string,
    @Body() body: VerifySiteOwnershipBatchDto,
    @CurrentUser() user: AuthenticatedUser
  ) {
    return this.ownershipChallenges.verifyBatch(id, body, user.sub);
  }

  @Roles(UserRole.admin)
  @Get("ownership-verification/batches/:id")
  getOwnershipVerificationBatch(@Param("id") id: string) {
    return this.ownershipChallenges.get(id);
  }

  @Roles(UserRole.admin)
  @Get("ownership-verification/batches")
  listOwnershipVerificationBatches(@Query("limit") limit?: string) {
    return this.ownershipChallenges.list(limit);
  }

  @Roles(UserRole.admin)
  @Post("cms-credentials/probes/batch")
  probeCmsCredentialBatch(
    @Body() body: CmsCredentialProbeBatchDto,
    @CurrentUser() user: AuthenticatedUser
  ) {
    return this.managedCms.probeBatch(body, user.sub);
  }

  @Roles(UserRole.admin)
  @Post("cms-canary-runs")
  createCmsCanaryRun(
    @Body() body: CmsCanaryRunCreateDto,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @CurrentUser() user: AuthenticatedUser
  ) {
    return this.cmsCanaryRuns.create(body, idempotencyKey, user.sub);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Get("cms-canary-runs")
  listCmsCanaryRuns(@Query("limit") limit?: string) {
    return this.cmsCanaryRuns.list(limit);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Get("cms-canary-runs/:runId")
  getCmsCanaryRun(@Param("runId") runId: string, @Query("itemLimit") itemLimit?: string) {
    return this.cmsCanaryRuns.get(runId, itemLimit);
  }

  @Roles(UserRole.admin)
  @Post("cms-canary-runs/:runId/start")
  startCmsCanaryRun(@Param("runId") runId: string, @Body() body: CmsCanaryRunWriteConfirmationDto, @CurrentUser() user: AuthenticatedUser) {
    return this.cmsCanaryRuns.start(runId, body, user.sub);
  }

  @Roles(UserRole.admin)
  @Post("cms-canary-runs/:runId/advance")
  advanceCmsCanaryRun(@Param("runId") runId: string, @CurrentUser() user: AuthenticatedUser) {
    return this.cmsCanaryRuns.advance(runId, user.sub);
  }

  @Roles(UserRole.admin)
  @Post("cms-canary-runs/:runId/reconcile")
  reconcileCmsCanaryRun(@Param("runId") runId: string, @CurrentUser() user: AuthenticatedUser) {
    return this.cmsCanaryRuns.reconcile(runId, user.sub);
  }

  @Roles(UserRole.admin)
  @Post("cms-canary-runs/:runId/pause")
  pauseCmsCanaryRun(@Param("runId") runId: string, @CurrentUser() user: AuthenticatedUser) {
    return this.cmsCanaryRuns.pause(runId, user.sub);
  }

  @Roles(UserRole.admin)
  @Post("cms-canary-runs/:runId/resume")
  resumeCmsCanaryRun(@Param("runId") runId: string, @Body() body: CmsCanaryRunWriteConfirmationDto, @CurrentUser() user: AuthenticatedUser) {
    return this.cmsCanaryRuns.resume(runId, body, user.sub);
  }

  @Roles(UserRole.admin)
  @Post("cms-canary-runs/:runId/cancel")
  cancelCmsCanaryRun(@Param("runId") runId: string, @CurrentUser() user: AuthenticatedUser) {
    return this.cmsCanaryRuns.cancel(runId, user.sub);
  }

  @Roles(UserRole.admin)
  @Post("cms-credentials/canaries/batch")
  queueCmsCanaryBatch(
    @Body() body: CmsPublicationCanaryBatchDto,
    @CurrentUser() user: AuthenticatedUser
  ) {
    return this.managedCms.queuePublicationCanaryBatch(body, user.sub);
  }

  @Roles(UserRole.admin)
  @Post(":id/cms-credentials/:credentialId/probe")
  probeCmsCredential(
    @Param("id") siteId: string,
    @Param("credentialId") credentialId: string,
    @CurrentUser() user: AuthenticatedUser
  ) {
    return this.managedCms.probe(siteId, credentialId, user.sub);
  }

  @Roles(UserRole.admin)
  @Post(":id/cms-credentials/:credentialId/canary")
  queueCmsCanary(
    @Param("id") siteId: string,
    @Param("credentialId") credentialId: string,
    @Body() body: CmsPublicationCanaryDto,
    @CurrentUser() user: AuthenticatedUser
  ) {
    return this.managedCms.queuePublicationCanary(siteId, credentialId, body, user.sub);
  }

  @Get(":id")
  get(@Param("id") id: string) {
    return this.sites.get(id);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Patch(":id")
  update(@Param("id") id: string, @Body() body: UpdateSiteDto) {
    return this.sites.update(id, body);
  }

  @Get(":id/scenarios")
  getScenarios(@Param("id") id: string) {
    return this.sites.getScenarios(id);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("bulk-update")
  bulkUpdate(@Body() body: BulkUpdateSitesDto) {
    return this.sites.bulkUpdate(body);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("scenario-smokes/batch")
  createScenarioSmokeBatch(@Body() body: CreateScenarioSmokeBatchDto) {
    return this.sites.createScenarioSmokeBatch(body);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("scenario-smokes/promote-passed")
  promotePassedSmokeBatch(@Body() body: PromotePassedSmokeBatchDto) {
    return this.sites.promotePassedSmokeBatch(body);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post(":id/scenarios")
  upsertScenario(@Param("id") id: string, @Body() body: UpsertScenarioDto) {
    return this.sites.upsertScenario(id, body);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post(":id/scenarios/:scenarioId/smoke")
  createScenarioSmoke(@Param("id") id: string, @Param("scenarioId") scenarioId: string, @Body() body: CreateScenarioSmokeDto) {
    return this.sites.createScenarioSmoke(id, scenarioId, body);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post(":id/scenarios/:scenarioId/promote")
  promoteScenario(@Param("id") id: string, @Param("scenarioId") scenarioId: string) {
    return this.sites.promoteScenario(id, scenarioId);
  }
}

function numericQuery(value: string | undefined, fallback: number) {
  if (value === undefined || value.trim() === "") return fallback;
  return Number(value);
}
