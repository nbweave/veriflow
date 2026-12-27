import { Body, Controller, Delete, Get, Param, Patch, Post, Query, Res, UseGuards } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import type { Response } from "express";
import { AuditService } from "../common/audit.service";
import { CurrentUser } from "../common/current-user.decorator";
import type { AuthenticatedUser } from "../common/authenticated-request";
import { JwtAuthGuard } from "../common/jwt-auth.guard";
import { Roles } from "../common/roles.decorator";
import { RolesGuard } from "../common/roles.guard";
import { DiscoveryQueueService } from "./discovery-queue.service";
import {
  DiscoveryService,
} from "./discovery.service";
import {
  CreateDiscoveryExclusionRequestDto,
  CreateDiscoveryRunRequestDto,
  ExcludeDiscoveryCandidateRequestDto,
  RejectDiscoveryCandidateRequestDto,
  RunAhrefsRequestDto,
  UpdateDiscoveryExclusionRequestDto
} from "./discovery-request.dto";

@UseGuards(JwtAuthGuard, RolesGuard)
@Controller("discovery")
export class DiscoveryController {
  constructor(
    private readonly discovery: DiscoveryService,
    private readonly queue: DiscoveryQueueService,
    private readonly audit: AuditService
  ) {}

  @Get("queue")
  getQueueSnapshot() {
    return this.queue.getSnapshot();
  }

  @Get("runs")
  listRuns() {
    return this.discovery.listRuns();
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("runs")
  async createRun(@Body() body: CreateDiscoveryRunRequestDto, @CurrentUser() user: AuthenticatedUser) {
    const run = await this.discovery.createRun(body, user.sub);
    await this.audit.write({
      userId: user.sub,
      action: "discovery.run.create",
      entity: "discovery_run",
      entityId: run.id,
      metadata: { startImmediately: Boolean(body.startImmediately) }
    });
    return body.startImmediately ? this.enqueueNewDraft(run.id) : run;
  }

  @Get("runs/:id/export.csv")
  async exportCsv(@Param("id") id: string, @Res() response: Response) {
    const csv = await this.discovery.exportCsv(id);
    response.setHeader("content-type", "text/csv; charset=utf-8");
    response.setHeader("content-disposition", `attachment; filename="discovery-${id}.csv"`);
    response.send(csv);
  }

  @Get("runs/:id/export.xlsx")
  async exportXlsx(@Param("id") id: string, @Res() response: Response) {
    const file = await this.discovery.exportXlsx(id);
    response.setHeader("content-type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    response.setHeader("content-disposition", `attachment; filename="discovery-${id}.xlsx"`);
    response.send(Buffer.from(file));
  }

  @Get("runs/:id/candidates")
  listCandidates(@Param("id") id: string, @Query("status") status?: string) {
    return this.discovery.listCandidates(id, status);
  }

  @Get("runs/:id")
  getRun(@Param("id") id: string) {
    return this.discovery.getRun(id);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("runs/:id/start")
  async startRun(@Param("id") id: string, @CurrentUser() user: AuthenticatedUser) {
    const run = await this.queue.enqueueRun(id);
    await this.audit.write({ userId: user.sub, action: "discovery.run.queue", entity: "discovery_run", entityId: id, metadata: { action: "run" } });
    return run;
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("runs/:id/repeat")
  async repeatRun(@Param("id") id: string, @CurrentUser() user: AuthenticatedUser) {
    const draft = await this.discovery.repeatRun(id, user.sub);
    await this.audit.write({
      userId: user.sub,
      action: "discovery.run.repeat",
      entity: "discovery_run",
      entityId: draft.id,
      metadata: { repeatedFromRunId: id }
    });
    return this.enqueueNewDraft(draft.id);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("runs/:id/cancel")
  async cancelRun(@Param("id") id: string, @CurrentUser() user: AuthenticatedUser) {
    const run = await this.queue.cancelRun(id);
    await this.audit.write({ userId: user.sub, action: "discovery.run.cancel", entity: "discovery_run", entityId: id });
    return run;
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("runs/:id/retry-failed")
  async retryFailed(@Param("id") id: string, @CurrentUser() user: AuthenticatedUser) {
    const run = await this.queue.enqueueRetry(id);
    await this.audit.write({ userId: user.sub, action: "discovery.run.queue", entity: "discovery_run", entityId: id, metadata: { action: "retry" } });
    return run;
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("runs/:id/ahrefs")
  async runAhrefs(@Param("id") id: string, @Body() body: RunAhrefsRequestDto, @CurrentUser() user: AuthenticatedUser) {
    const run = await this.queue.enqueueAhrefs(id, body);
    await this.audit.write({
      userId: user.sub,
      action: "discovery.run.queue",
      entity: "discovery_run",
      entityId: id,
      metadata: { action: "ahrefs", limit: body.limit, forceRefresh: Boolean(body.forceRefresh) }
    });
    return run;
  }

  @Get("candidates/:id")
  getCandidate(@Param("id") id: string) {
    return this.discovery.getCandidate(id);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("candidates/:id/accept")
  async acceptCandidate(@Param("id") id: string, @CurrentUser() user: AuthenticatedUser) {
    const candidate = await this.discovery.acceptCandidate(id);
    await this.audit.write({ userId: user.sub, action: "discovery.candidate.accept", entity: "discovery_candidate", entityId: id });
    return candidate;
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("candidates/:id/recheck")
  async recheckCandidate(@Param("id") id: string, @CurrentUser() user: AuthenticatedUser) {
    const candidate = await this.discovery.recheckCandidate(id);
    await this.audit.write({ userId: user.sub, action: "discovery.candidate.recheck", entity: "discovery_candidate", entityId: id });
    return candidate;
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("candidates/:id/reject")
  async rejectCandidate(@Param("id") id: string, @Body() body: RejectDiscoveryCandidateRequestDto, @CurrentUser() user: AuthenticatedUser) {
    const candidate = await this.discovery.rejectCandidate(id, body);
    await this.audit.write({
      userId: user.sub,
      action: "discovery.candidate.reject",
      entity: "discovery_candidate",
      entityId: id,
      metadata: { reason: body.reason }
    });
    return candidate;
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("candidates/:id/exclude")
  excludeCandidate(@Param("id") id: string, @Body() body: ExcludeDiscoveryCandidateRequestDto, @CurrentUser() user: AuthenticatedUser) {
    return this.excludeCandidateWithAudit(id, body, user);
  }

  @Get("exclusions")
  listExclusions() {
    return this.discovery.listExclusions();
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("exclusions")
  async createExclusion(@Body() body: CreateDiscoveryExclusionRequestDto, @CurrentUser() user: AuthenticatedUser) {
    const exclusion = await this.discovery.createExclusion(body, user.sub);
    await this.audit.write({ userId: user.sub, action: "discovery.exclusion.create", entity: "discovery_exclusion", entityId: exclusion.id });
    return exclusion;
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Patch("exclusions/:id")
  async updateExclusion(@Param("id") id: string, @Body() body: UpdateDiscoveryExclusionRequestDto, @CurrentUser() user: AuthenticatedUser) {
    const exclusion = await this.discovery.updateExclusion(id, body);
    await this.audit.write({ userId: user.sub, action: "discovery.exclusion.update", entity: "discovery_exclusion", entityId: id });
    return exclusion;
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Delete("exclusions/:id")
  async deleteExclusion(@Param("id") id: string, @CurrentUser() user: AuthenticatedUser) {
    const result = await this.discovery.deleteExclusion(id);
    await this.audit.write({ userId: user.sub, action: "discovery.exclusion.delete", entity: "discovery_exclusion", entityId: id });
    return result;
  }

  private async excludeCandidateWithAudit(id: string, body: ExcludeDiscoveryCandidateRequestDto, user: AuthenticatedUser) {
    const result = await this.discovery.excludeCandidate(id, body, user.sub);
    await this.audit.write({
      userId: user.sub,
      action: "discovery.candidate.exclude",
      entity: "discovery_candidate",
      entityId: id,
      metadata: { reason: body.reason, scope: body.scope, projectId: body.projectId, urlOnly: Boolean(body.urlOnly) }
    });
    return result;
  }

  private async enqueueNewDraft(id: string) {
    try {
      return await this.queue.enqueueRun(id);
    } catch (error) {
      const draft = await this.discovery.getRun(id);
      return {
        ...draft,
        queue: {
          enqueued: false,
          action: "run",
          error: error instanceof Error ? error.message : "Discovery queue is unavailable; the run remains a draft"
        }
      };
    }
  }
}
