import { Body, Controller, Get, NotFoundException, Param, Post, Query, UseGuards } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { JwtAuthGuard } from "../common/jwt-auth.guard";
import { Roles } from "../common/roles.decorator";
import { RolesGuard } from "../common/roles.guard";
import { CurrentUser } from "../common/current-user.decorator";
import type { AuthenticatedUser } from "../common/authenticated-request";
import { PlatformAiAdapterFactory } from "./platform-ai-adapter-factory";
import { PlatformFlagsService } from "./platform-flags";
import { ApproveAdapterDraftSandboxDto, AttachReadonlyEnrichmentDto, CreateAcceptedEvidenceAdapterCandidateDto, CreateAdapterDraftReviewDto, CreateSubscriptionAgentAdapterCandidateDto, CreateAiDraftPilotDto, MaterializeTypedApiCapabilityDto, RunAdapterDraftLocalSandboxDto } from "./platform-run.dto";
import { PlatformAiDraftReviewService } from "./platform-ai-draft-review.service";
import { PlatformAiEnrichmentService } from "./platform-ai-enrichment.service";
import { PlatformAiLocalSandboxService } from "./platform-ai-local-sandbox.service";
import { PlatformAiGeneralizedSandboxService } from "./platform-ai-generalized-sandbox.service";
import { PlatformProductionReadinessService } from "./platform-production-readiness.service";
import { PlatformAiAdapterCandidateService } from "./platform-ai-adapter-candidate.service";
import { PlatformTypedApiCapabilityService } from "./platform-typed-api-capability.service";
import { VNextAdapterDecisionDto } from "./platform-vnext-adapter-registry.dto";

@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.admin, UserRole.operator, UserRole.viewer)
@Controller("platform-ai")
export class PlatformAiController {
  constructor(private readonly drafts: PlatformAiAdapterFactory, private readonly flags: PlatformFlagsService, private readonly reviews: PlatformAiDraftReviewService, private readonly enrichment: PlatformAiEnrichmentService, private readonly sandbox: PlatformAiLocalSandboxService, private readonly generalizedSandbox: PlatformAiGeneralizedSandboxService, private readonly readiness: PlatformProductionReadinessService, private readonly candidates: PlatformAiAdapterCandidateService, private readonly typedApiCapabilities: PlatformTypedApiCapabilityService) {}

  @Get("health")
  @Roles(UserRole.admin, UserRole.operator)
  health() { return this.drafts.healthCheck(); }

  @Get("drafts")
  list(@Query("siteId") siteId?: string) { this.assertReadEnabled(); return this.drafts.listDrafts(siteId); }

  @Post("pilot")
  @Roles(UserRole.admin, UserRole.operator)
  pilot(@Body() body: CreateAiDraftPilotDto) { return this.drafts.createPilot(body.siteIds); }

  @Post("candidates/from-accepted-evidence")
  @Roles(UserRole.admin, UserRole.operator)
  candidate(@Body() body: CreateAcceptedEvidenceAdapterCandidateDto) { return this.candidates.create(body); }

  /** Operator-only: a candidate whose proposal a subscription agent authored, validated exactly like model output. It
   * makes no paid model call, and it is never CANARY_ELIGIBLE without the approve route below. */
  @Post("candidates/from-accepted-evidence/agent-proposal")
  @Roles(UserRole.admin, UserRole.operator)
  agentProposalCandidate(@Body() body: CreateSubscriptionAgentAdapterCandidateDto, @CurrentUser() actor: AuthenticatedUser) { return this.candidates.createFromSubscriptionProposal(body, actor); }

  @Post("typed-api-capabilities/materialize")
  @Roles(UserRole.admin, UserRole.operator)
  materializeTypedApiCapability(@Body() body: MaterializeTypedApiCapabilityDto) { return this.typedApiCapabilities.materialize(body); }

  @Get("candidates")
  candidatesList(@Query("siteId") siteId?: string) { this.assertReadEnabled(); return this.candidates.list(siteId); }

  @Post("candidates/:id/approve")
  @Roles(UserRole.admin, UserRole.operator)
  approveCandidate(@Param("id") candidateId: string, @Body() body: VNextAdapterDecisionDto, @CurrentUser() actor: AuthenticatedUser) {
    return this.candidates.review(candidateId, "approve", body.reason, actor);
  }

  @Post("candidates/:id/reject")
  @Roles(UserRole.admin, UserRole.operator)
  rejectCandidate(@Param("id") candidateId: string, @Body() body: VNextAdapterDecisionDto, @CurrentUser() actor: AuthenticatedUser) {
    return this.candidates.review(candidateId, "reject", body.reason, actor);
  }

  // Review changes metadata only. It cannot create an Adapter, queue a browser
  // job, or authorize an execution path.
  @Post("drafts/:id/approve-sandbox")
  @Roles(UserRole.admin, UserRole.operator)
  approve(@Param("id") id: string) { this.assertReadEnabled(); return this.drafts.review(id, true); }

  @Post("drafts/:id/reject")
  @Roles(UserRole.admin, UserRole.operator)
  reject(@Param("id") id: string) { this.assertReadEnabled(); return this.drafts.review(id, false); }

  @Get("drafts/:id/review")
  inspect(@Param("id") id: string) { this.assertReadEnabled(); return this.reviews.inspect(id); }

  @Get("drafts/:id/production-readiness")
  productionReadiness(@Param("id") id: string) { this.assertReadEnabled(); return this.readiness.inspect(id); }

  @Post("drafts/:id/review")
  @Roles(UserRole.admin, UserRole.operator)
  review(@Param("id") draftId: string, @Body() body: CreateAdapterDraftReviewDto) {
    this.assertReadEnabled(); return this.reviews.review({ draftId, ...body });
  }

  @Post("drafts/:id/approve-local-sandbox")
  @Roles(UserRole.admin, UserRole.operator)
  approveLocalSandbox(@Param("id") id: string, @Body() body: ApproveAdapterDraftSandboxDto) { this.assertReadEnabled(); return this.reviews.approveForLocalSandbox(id, body.reviewer); }

  @Post("drafts/:id/enrichment")
  @Roles(UserRole.admin, UserRole.operator)
  enrich(@Param("id") id: string, @Body() body: AttachReadonlyEnrichmentDto) {
    this.assertReadEnabled();
    if (!this.flags.enabled("AI_READONLY_ENRICHMENT")) throw new NotFoundException("AI read-only enrichment is disabled");
    return this.enrichment.attach(id, body);
  }

  @Post("drafts/:id/local-sandbox")
  @Roles(UserRole.admin, UserRole.operator)
  sandboxRun(@Param("id") id: string, @Body() body: RunAdapterDraftLocalSandboxDto) { this.assertReadEnabled(); return this.sandbox.run(id, body.fixtureOrigin); }

  @Get("sandbox-validations")
  sandboxValidations() { this.assertReadEnabled(); return this.generalizedSandbox.list(); }

  private assertReadEnabled() {
    if (!this.flags.enabled("AI_PROVIDER_ENABLED") || !this.flags.enabled("AI_SITE_CLASSIFICATION") || !this.flags.enabled("AI_ADAPTER_DRAFTING")) {
      throw new NotFoundException("AI adapter drafting is disabled");
    }
  }
}
