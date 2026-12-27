import { Body, Controller, Get, Headers, HttpCode, Param, Post, Query, UseGuards } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import type { AuthenticatedUser } from "../common/authenticated-request";
import { AuditService } from "../common/audit.service";
import { CurrentUser } from "../common/current-user.decorator";
import { JwtAuthGuard } from "../common/jwt-auth.guard";
import { Roles } from "../common/roles.decorator";
import { RolesGuard } from "../common/roles.guard";
import {
  AnalyzeCrowdPlanDto,
  CollectCrowdPlanDto,
  CreateCrowdPlansDto,
  CreateForumDraftDto,
  GenerateForumDraftDto,
  CrowdPlanDecisionDto,
  CrowdPlanQueryDto
} from "./crowd-placement.dto";
import { CrowdPlacementService } from "./crowd-placement.service";
import { CrowdDispatchService } from "./crowd-dispatch.service";

@UseGuards(JwtAuthGuard, RolesGuard)
@Controller()
export class CrowdPlacementController {
  constructor(
    private readonly crowdPlacement: CrowdPlacementService,
    private readonly audit: AuditService,
    private readonly crowdDispatch: CrowdDispatchService
  ) {}

  @Roles(UserRole.admin, UserRole.operator)
  @Post("projects/:projectId/crowd-plans")
  async createPlans(
    @Param("projectId") projectId: string,
    @Body() body: CreateCrowdPlansDto,
    @CurrentUser() user: AuthenticatedUser
  ) {
    const run = await this.crowdPlacement.createPlans(projectId, body, user.sub);
    await this.audit.write({
      userId: user.sub,
      action: "crowd.plan_run.create",
      entity: "crowd_plan_run",
      entityId: run.id,
      metadata: {
        projectId,
        projectRunId: run.projectRunId,
        dedicatedPlanningRunCreated: !body.projectRunId,
        planCount: run.plans.length,
        shadowMode: true,
        externalWriteCreated: false
      }
    });
    return run;
  }

  @Get("crowd-plans")
  listPlans(@Query() query: CrowdPlanQueryDto) {
    return this.crowdPlacement.listPlans(query);
  }

  @Get("crowd-planning-options")
  getPlanningOptions() {
    return this.crowdPlacement.getPlanningOptions();
  }

  @Get("crowd-plans/:id")
  getPlan(@Param("id") id: string) {
    return this.crowdPlacement.getPlan(id);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("crowd-plans/:id/collect")
  async collect(
    @Param("id") id: string,
    @Body() body: CollectCrowdPlanDto,
    @CurrentUser() user: AuthenticatedUser
  ) {
    const result = await this.crowdPlacement.collectPlan(id, body);
    await this.audit.write({
      userId: user.sub,
      action: "crowd.plan.collect_read_only",
      entity: "crowd_placement_plan",
      entityId: id,
      metadata: {
        summary: result.summary,
        opportunityCount: result.opportunities.length,
        selectedOpportunityId: result.selectedOpportunityId,
        externalWriteCreated: false
      }
    });
    return result;
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("crowd-plans/:id/collect-async")
  @HttpCode(202)
  queueCollection(
    @Param("id") id: string,
    @Body() body: CollectCrowdPlanDto,
    @CurrentUser() user: AuthenticatedUser
  ) {
    return this.crowdPlacement.queueCollection(id, body, user.sub);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("crowd-plans/:id/analyze")
  async analyze(
    @Param("id") id: string,
    @Body() body: AnalyzeCrowdPlanDto,
    @CurrentUser() user: AuthenticatedUser
  ) {
    const result = await this.crowdPlacement.analyzePlan(id, body);
    await this.audit.write({
      userId: user.sub,
      action: "crowd.plan.analyze",
      entity: "crowd_opportunity",
      entityId: result.opportunity.id,
      metadata: {
        planId: id,
        action: result.decision.action,
        eligible: result.decision.eligible,
        reasonCodes: result.decision.reasonCodes,
        contextHash: result.opportunity.contextHash,
        externalWriteCreated: false
      }
    });
    return result;
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("crowd-plans/:id/drafts")
  async createDraft(
    @Param("id") id: string,
    @Body() body: CreateForumDraftDto,
    @CurrentUser() user: AuthenticatedUser
  ) {
    const result = await this.crowdPlacement.createDraft(id, body, user.sub);
    await this.audit.write({
      userId: user.sub,
      action: "crowd.draft.create",
      entity: "forum_draft_revision",
      entityId: result.revision.id,
      metadata: {
        planId: id,
        revision: result.revision.revision,
        contentHash: result.revision.contentHash,
        policyPassed: result.evaluation.passed,
        failedReasonCodes: result.evaluation.failedReasonCodes,
        externalWriteCreated: false
      }
    });
    return result;
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("crowd-plans/:id/drafts/generate")
  async generateDraft(
    @Param("id") id: string,
    @Body() body: GenerateForumDraftDto,
    @CurrentUser() user: AuthenticatedUser
  ) {
    const result = await this.crowdPlacement.generateDraft(id, body, user.sub);
    await this.audit.write({
      userId: user.sub,
      action: "crowd.draft.generate",
      entity: "forum_draft_revision",
      entityId: result.revision.id,
      metadata: {
        planId: id,
        revision: result.revision.revision,
        generatorVersion: result.revision.generatorVersion,
        policyPassed: result.evaluation.passed,
        externalWriteCreated: false
      }
    });
    return result;
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("crowd-plans/:id/decision")
  async decide(
    @Param("id") id: string,
    @Body() body: CrowdPlanDecisionDto,
    @Headers("idempotency-key") idempotencyKey: string | undefined,
    @CurrentUser() user: AuthenticatedUser
  ) {
    return this.crowdPlacement.decide(id, body, user.sub, idempotencyKey ?? "");
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("crowd-plans/:id/queue")
  async queue(@Param("id") id: string, @CurrentUser() user: AuthenticatedUser) {
    try {
      return await this.crowdDispatch.queuePlan(id, user.sub);
    } catch (error) {
      await this.audit.write({
        userId: user.sub,
        action: "crowd.queue.blocked",
        entity: "crowd_placement_plan",
        entityId: id,
        metadata: { reason: crowdQueueFailureCode(error), externalWriteCreated: false }
      });
      throw error;
    }
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("crowd-plans/:id/cancel")
  async cancel(@Param("id") id: string, @CurrentUser() user: AuthenticatedUser) {
    const plan = await this.crowdPlacement.cancel(id);
    await this.audit.write({
      userId: user.sub,
      action: "crowd.plan.cancel",
      entity: "crowd_placement_plan",
      entityId: id,
      metadata: { externalWriteCreated: false }
    });
    return plan;
  }

  @Get("crowd-plans/:id/verifications")
  getVerifications(@Param("id") id: string) {
    return this.crowdPlacement.getVerifications(id);
  }
}

function crowdQueueFailureCode(error: unknown) {
  if (error && typeof error === "object" && "getResponse" in error && typeof error.getResponse === "function") {
    const response = error.getResponse();
    if (response && typeof response === "object" && "code" in response && typeof response.code === "string") {
      return response.code;
    }
  }
  return "crowd_queue_blocked";
}
