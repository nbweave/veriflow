import { Body, Controller, Get, Param, Patch, Post, Query, UseGuards } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { JwtAuthGuard } from "../common/jwt-auth.guard";
import { Roles } from "../common/roles.decorator";
import { RolesGuard } from "../common/roles.guard";
import { CurrentUser } from "../common/current-user.decorator";
import type { AuthenticatedUser } from "../common/authenticated-request";
import { AdapterFactoryBatchPreviewDto, CreateAdapterFactoryBrowserBatchDto, CreateAdapterFactoryHttpBatchDto, TransitionAdapterFactoryCandidateDto, UpdateAdapterFactoryPricingDto } from "./platform-run.dto";
import { PlatformAdapterFactoryService } from "./platform-adapter-factory.service";
import { PlatformFlagsService } from "./platform-flags";

@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.admin, UserRole.operator, UserRole.viewer)
@Controller("platform-factory")
export class PlatformAdapterFactoryController {
  constructor(private readonly factory: PlatformAdapterFactoryService, private readonly flags: PlatformFlagsService) {}

  @Get("reconciliation")
  reconciliation() { this.assertVisible(); return this.factory.reconciliation(); }

  @Get("dashboard")
  dashboard(@Query("page") page?: string, @Query("limit") limit?: string, @Query("status") status?: string, @Query("minConfidence") minConfidence?: string, @Query("ready") ready?: string) {
    this.assertVisible(); return this.factory.dashboard({ page: page ? Number(page) : undefined, limit: limit ? Number(limit) : undefined, status, minConfidence: minConfidence ? Number(minConfidence) : undefined, onlyReady: ready === "true" });
  }

  @Get("cost/:siteId")
  cost(@Param("siteId") siteId: string) { this.assertVisible(); return this.factory.costLedger(siteId); }

  /** Preview is intentionally the only batch action in Phase 5A. */
  @Post("batches/preview")
  @Roles(UserRole.admin, UserRole.operator)
  preview(@Body() body: AdapterFactoryBatchPreviewDto) { this.assertVisible(); return this.factory.previewBatch(body); }

  @Get("batches/risk-review")
  @Roles(UserRole.admin, UserRole.operator)
  riskReview() { this.assertVisible(); return this.factory.reviewPilotTwenty(); }

  @Get("batches/adaptive-readiness")
  @Roles(UserRole.admin, UserRole.operator)
  adaptiveReadiness(@Query("limit") limit?: string) { this.assertVisible(); return this.factory.adaptiveReadinessAudit(limit ? Number(limit) : 30); }

  @Post("batches/adaptive-readiness/refresh")
  @Roles(UserRole.admin, UserRole.operator)
  refreshAdaptiveReadiness() { this.assertVisible(); return this.factory.refreshAdaptiveReadiness(); }

  @Post("batches/browser-review/mark")
  @Roles(UserRole.admin, UserRole.operator)
  markBrowserReviewRequired() { this.assertVisible(); return this.factory.markBrowserReviewRequired(); }

  @Get("batches/browser-observation/preview")
  @Roles(UserRole.admin, UserRole.operator)
  browserPreview(@Query("limit") limit?: string) { this.assertVisible(); return this.factory.previewBrowserBatch(limit ? Number(limit) : 5); }

  @Post("batches/browser-observation")
  @Roles(UserRole.admin, UserRole.operator)
  createBrowserBatch(@Body() body: CreateAdapterFactoryBrowserBatchDto, @CurrentUser() user: AuthenticatedUser) { this.assertVisible(); return this.factory.createBrowserBatch(body, { id: user.sub, email: user.email }); }

  @Post("batches/browser-observation/:batchId/start")
  @Roles(UserRole.admin, UserRole.operator)
  startBrowserBatch(@Param("batchId") batchId: string, @CurrentUser() user: AuthenticatedUser) { this.assertVisible(); return this.factory.startBrowserBatch(batchId, { id: user.sub, email: user.email }); }

  @Post("batches/http")
  @Roles(UserRole.admin, UserRole.operator)
  createHttpBatch(@Body() body: CreateAdapterFactoryHttpBatchDto, @CurrentUser() user: AuthenticatedUser) { this.assertVisible(); return this.factory.createHttpBatch({ ...body, concurrency: body.concurrency ?? 2 }, { id: user.sub, email: user.email }); }

  @Get("batches/:batchId")
  batch(@Param("batchId") batchId: string) { this.assertVisible(); return this.factory.batchDetail(batchId); }

  @Post("batches/:batchId/stop")
  @Roles(UserRole.admin, UserRole.operator)
  stopHttpBatch(@Param("batchId") batchId: string, @CurrentUser() user: AuthenticatedUser) { this.assertVisible(); return this.factory.stopHttpBatch(batchId, { id: user.sub, email: user.email }); }

  @Patch("candidates/:siteId/pricing")
  @Roles(UserRole.admin, UserRole.operator)
  pricing(@Param("siteId") siteId: string, @Body() body: UpdateAdapterFactoryPricingDto) { this.assertVisible(); return this.factory.updatePricing(siteId, body); }

  /** Metadata-only progression. Production statuses are rejected by service. */
  @Post("candidates/:siteId/transition")
  @Roles(UserRole.admin, UserRole.operator)
  transition(@Param("siteId") siteId: string, @Body() body: TransitionAdapterFactoryCandidateDto) { this.assertVisible(); return this.factory.transition(siteId, body.status); }

  @Post("candidates/:siteId/ai-draft")
  @Roles(UserRole.admin, UserRole.operator)
  aiDraft(@Param("siteId") siteId: string) { this.assertVisible(); return this.factory.runAiDraft(siteId); }

  private assertVisible() {
    if (!this.flags.enabled("NEW_PLATFORM_PIPELINE") || !this.flags.enabled("NEW_PLATFORM_UI")) throw new Error("adapter_factory_control_center_disabled");
  }
}
