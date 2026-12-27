import { Body, Controller, Get, NotFoundException, Param, Post, Query, UseGuards } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { JwtAuthGuard } from "../common/jwt-auth.guard";
import { CurrentUser } from "../common/current-user.decorator";
import type { AuthenticatedUser } from "../common/authenticated-request";
import { Roles } from "../common/roles.decorator";
import { RolesGuard } from "../common/roles.guard";
import { PlatformFlagsService } from "./platform-flags";
import { ListPlatformRunsDto, ShadowDashboardDto } from "./platform-run.dto";
import { PlatformRunService } from "./platform-run.service";
import { ProductionCleanLoginRunner } from "./production-clean-login-runner";
import { PlatformFirstLiveCandidateService } from "./platform-first-live-candidate.service";
import { PlatformContractCompletionService } from "./platform-contract-completion.service";
import { PlatformAuthenticatedReadonlyDiscoveryService } from "./platform-authenticated-readonly-discovery.service";
import { PlatformAnonymousLoginFormObservationService } from "./platform-anonymous-login-form-observation.service";
import { PlatformDiscoveryFactoryService } from "./platform-discovery-factory.service";
import { PlatformDiscoveryFactoryPilotService } from "./platform-discovery-factory-pilot.service";
import { PlatformLoginEvidenceExpansionService } from "./platform-login-evidence-expansion.service";
import { PlatformLoginMutationReviewService } from "./platform-login-mutation-review.service";

@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.admin, UserRole.operator, UserRole.viewer)
@Controller("platform-runs")
export class PlatformRunsController {
  constructor(private readonly runs: PlatformRunService, private readonly flags: PlatformFlagsService, private readonly productionCleanLogin: ProductionCleanLoginRunner, private readonly firstLive: PlatformFirstLiveCandidateService, private readonly completion: PlatformContractCompletionService, private readonly readonlyDiscovery: PlatformAuthenticatedReadonlyDiscoveryService, private readonly anonymousLoginFormObservation: PlatformAnonymousLoginFormObservationService, private readonly discoveryFactory: PlatformDiscoveryFactoryService, private readonly discoveryPilot: PlatformDiscoveryFactoryPilotService, private readonly loginEvidenceExpansion?: PlatformLoginEvidenceExpansionService, private readonly loginMutationReview?: PlatformLoginMutationReviewService) {}

  @Get()
  async list(@Query() query: ListPlatformRunsDto) {
    this.assertEnabled();
    return this.runs.listReadOnly({ status: query.status, siteId: query.siteId, createdFrom: query.createdFrom ? new Date(query.createdFrom) : undefined, createdTo: query.createdTo ? new Date(query.createdTo) : undefined, sort: query.sort ?? "createdAt", direction: query.direction ?? "desc", page: query.page ?? 0, limit: query.limit ?? 25 });
  }

  @Get("shadow")
  async shadowDashboard(@Query() query: ShadowDashboardDto) {
    this.assertEnabled();
    return this.runs.shadowDashboard({ batchId: query.batchId ?? "pc_batch_20260803", revision: query.revision ?? "registry-v1", status: query.status, page: query.page ?? 0, limit: query.limit ?? 50 });
  }

  @Get("discovery-factory")
  @Roles(UserRole.admin, UserRole.operator)
  async discoveryFactoryDashboard(@Query("limit") limit?: string) {
    this.assertEnabled();
    return this.discoveryFactory.dashboard(limit === undefined ? 50 : Number(limit));
  }

  @Get("discovery-factory/login-form-pilot")
  @Roles(UserRole.admin, UserRole.operator)
  async discoveryLoginFormPilot(@Query("limit") limit?: string) {
    this.assertEnabled();
    return this.discoveryPilot.preview(limit === undefined ? 10 : Number(limit));
  }

  @Get("discovery-factory/login-evidence-expansion")
  @Roles(UserRole.admin, UserRole.operator)
  async loginEvidenceExpansionPreview(@Query("limit") limit?: string) {
    this.assertEnabled();
    if (!this.loginEvidenceExpansion) throw new NotFoundException("login evidence expansion is unavailable");
    return this.loginEvidenceExpansion.preview(limit === undefined ? 20 : Number(limit));
  }

  // This creates only an immutable HTTP acquisition plan. The runner is not
  // part of Phase 11C and a separate operator approval is required.
  @Post("discovery-factory/login-evidence-expansion/prepare")
  @Roles(UserRole.admin, UserRole.operator)
  async prepareLoginEvidenceExpansion() {
    this.assertEnabled();
    if (!this.loginEvidenceExpansion) throw new NotFoundException("login evidence expansion is unavailable");
    return this.loginEvidenceExpansion.prepareHttpPlan();
  }

  @Get("clean-login-readiness/:siteId")
  @Roles(UserRole.admin, UserRole.operator)
  async cleanLoginReadiness(@Param("siteId") siteId: string) { this.assertEnabled(); return this.productionCleanLogin.readiness(siteId); }

  @Get("first-live-candidates")
  @Roles(UserRole.admin, UserRole.operator)
  async firstLiveCandidates(@Query("limit") limit?: string) { this.assertEnabled(); return this.firstLive.rank(limit === undefined ? 5 : Number(limit)); }

  @Get("contract-completion")
  @Roles(UserRole.admin, UserRole.operator)
  async contractCompletion(@Query("limit") limit?: string) { this.assertEnabled(); return this.completion.list(limit === undefined ? 5 : Number(limit)); }

  // Preparation persists immutable metadata only. There is deliberately no
  // start/discovery endpoint in Phase 10A.
  @Post("contract-completion/:siteId/prepare")
  @Roles(UserRole.admin, UserRole.operator)
  async prepareContractCompletion(@Param("siteId") siteId: string) { this.assertEnabled(); return this.completion.prepare(siteId); }

  @Get("contract-completion/plans")
  @Roles(UserRole.admin, UserRole.operator)
  async discoveryPlans(@Query("limit") limit?: string) { this.assertEnabled(); return this.completion.listPreparedPlans(limit === undefined ? 5 : Number(limit)); }

  @Get("contract-completion/plans/:planId/preflight")
  @Roles(UserRole.admin, UserRole.operator)
  async discoveryPreflight(@Param("planId") planId: string) { this.assertEnabled(); return this.readonlyDiscovery.preflight(planId); }

  @Get("contract-completion/login-form/forensic/:domain")
  @Roles(UserRole.admin, UserRole.operator)
  async loginFormForensic(@Param("domain") domain: string) { this.assertEnabled(); return this.anonymousLoginFormObservation.forensic(domain); }

  @Get("contract-completion/login-form/plans")
  @Roles(UserRole.admin, UserRole.operator)
  async anonymousLoginFormPlans(@Query("limit") limit?: string) { this.assertEnabled(); return this.anonymousLoginFormObservation.listPlans(limit === undefined ? 5 : Number(limit)); }

  // This persists only an immutable, non-approved anonymous observation plan.
  // There is intentionally no start endpoint in Phase 10E.
  @Post("contract-completion/login-form/:domain/prepare")
  @Roles(UserRole.admin, UserRole.operator)
  async prepareAnonymousLoginForm(@Param("domain") domain: string) { this.assertEnabled(); return this.anonymousLoginFormObservation.prepare(domain); }

  @Get("contract-completion/login-form/plans/:planId/preflight")
  @Roles(UserRole.admin, UserRole.operator)
  async anonymousLoginFormPreflight(@Param("planId") planId: string) { this.assertEnabled(); return this.anonymousLoginFormObservation.preflight(planId); }

  @Post("contract-completion/login-form/envelopes/:envelopeId/review-approvals")
  @Roles(UserRole.admin, UserRole.operator)
  async createLoginMutationReviewApproval(@Param("envelopeId") envelopeId: string, @Body() body: { observationRunId: string; observationEvidenceHash: string; submitEvidenceHash: string; expiresInMinutes: number }, @CurrentUser() user: AuthenticatedUser) {
    this.assertEnabled(); if (!this.loginMutationReview) throw new NotFoundException("login mutation review is unavailable");
    return this.loginMutationReview.createApproval({ envelopeId, ...body, actorId: user.sub });
  }

  @Post("contract-completion/login-form/review-approvals/:approvalId/consume")
  @Roles(UserRole.admin, UserRole.operator)
  async reviewLoginMutationEnvelope(@Param("approvalId") approvalId: string, @Body() body: { observationEvidenceHash: string; submitEvidenceHash: string }, @CurrentUser() user: AuthenticatedUser) {
    this.assertEnabled(); if (!this.loginMutationReview) throw new NotFoundException("login mutation review is unavailable");
    return this.loginMutationReview.review({ approvalId, ...body, actorId: user.sub });
  }

  @Get(":id")
  async get(@Param("id") id: string) { this.assertEnabled(); const run = await this.runs.getRun(id); if (!run) throw new NotFoundException("Platform run not found"); return run; }
  @Get(":id/events")
  async events(@Param("id") id: string) { this.assertEnabled(); return this.runs.listEvents(id); }
  @Get(":id/evidence")
  async evidence(@Param("id") id: string) { this.assertEnabled(); return this.runs.listEvidence(id); }
  private assertEnabled() { if (!this.flags.enabled("NEW_PLATFORM_PIPELINE")) throw new NotFoundException("Platform pipeline is disabled"); }
}
