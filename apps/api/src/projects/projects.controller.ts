import { Body, Controller, Get, Param, Patch, Post, Res, UploadedFile, UseGuards, UseInterceptors } from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { UserRole } from "@prisma/client";
import type { Response } from "express";
import { CurrentUser } from "../common/current-user.decorator";
import type { AuthenticatedUser } from "../common/authenticated-request";
import { JwtAuthGuard } from "../common/jwt-auth.guard";
import { Roles } from "../common/roles.decorator";
import { RolesGuard } from "../common/roles.guard";
import { SINGLE_FILE_UPLOAD_OPTIONS } from "../common/upload-policy";
import { type StartProjectBatchDto } from "./project-batch";
import { ProjectsService, type CreateProjectDto, type StartCandidateCanaryDto, type StartProjectDto, type UpdateProjectDto } from "./projects.service";

@UseGuards(JwtAuthGuard, RolesGuard)
@Controller("projects")
export class ProjectsController {
  constructor(private readonly projects: ProjectsService) {}

  @Roles(UserRole.admin, UserRole.operator)
  @Post(":id/submitted-account-proof/intake")
  intakeSubmittedProof(@Param("id") id: string, @CurrentUser() user: AuthenticatedUser) {
    return this.projects.intakeSubmittedProof(id, user.sub);
  }

  @Get()
  list() {
    return this.projects.list();
  }

  @Get(":id/qualification-preview")
  previewQualification(@Param("id") id: string) {
    return this.projects.previewQualification(id);
  }

  @Get(":id")
  get(@Param("id") id: string) {
    return this.projects.get(id);
  }

  @Get(":id/domain-catalog")
  domainCatalog(@Param("id") id: string) { return this.projects.domainBatchCatalog(id); }

  @Post(":id/domain-batch/preview")
  previewDomainBatch(@Param("id") id: string, @Body() body: unknown) { return this.projects.previewDomainBatch(id, body); }

  @Roles(UserRole.admin, UserRole.operator)
  @Post(":id/domain-batch/start")
  startDomainBatch(@Param("id") id: string, @Body() body: { input?: unknown; previewHash?: unknown }, @CurrentUser() user: AuthenticatedUser) {
    return this.projects.startDomainBatch(id, body, user.sub);
  }

  @Get(":id/runs/:runId/brief")
  domainBatchBrief(@Param("id") id: string, @Param("runId") runId: string) { return this.projects.domainBatchBrief(id, runId); }

  @Roles(UserRole.admin, UserRole.operator)
  @Post()
  create(@Body() body: CreateProjectDto, @CurrentUser() user: AuthenticatedUser) {
    return this.projects.create(body, user.sub);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Patch(":id")
  updateDraft(@Param("id") id: string, @Body() body: UpdateProjectDto, @CurrentUser() user: AuthenticatedUser) {
    return this.projects.updateDraft(id, body, user.sub);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("batch/start")
  startBatch(@Body() body: StartProjectBatchDto, @CurrentUser() user: AuthenticatedUser) {
    return this.projects.startBatch(body, user.sub);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("import-brief")
  @UseInterceptors(FileInterceptor("file", SINGLE_FILE_UPLOAD_OPTIONS))
  importBrief(@UploadedFile() file: Express.Multer.File, @CurrentUser() user: AuthenticatedUser) {
    return this.projects.importBriefXlsx(file, user.sub);
  }

  @Get("import-brief/template")
  async importBriefTemplate(@Res() response: Response) {
    const file = await this.projects.createBriefTemplate();
    response.setHeader("content-type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    response.setHeader("content-disposition", 'attachment; filename="project-brief-template.xlsx"');
    response.send(Buffer.from(file));
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post(":id/candidate-canary-runs")
  startCandidateCanary(@Param("id") id: string, @Body() body: StartCandidateCanaryDto, @CurrentUser() user: AuthenticatedUser) {
    return this.projects.startCandidateCanary(id, user.sub, body);
  }

  /** One owner-approved additional recovery login (account-recovery-reauthorization.ts); it starts nothing. */
  @Roles(UserRole.admin, UserRole.operator)
  @Post(":id/account-recovery-reauthorizations")
  createAccountRecoveryReauthorization(@Param("id") id: string, @Body() body: unknown, @CurrentUser() user: AuthenticatedUser) {
    return this.projects.createAccountRecoveryReauthorization(id, user.sub, body);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post(":id/account-recovery-reauthorizations/:authorizationId/revoke")
  revokeAccountRecoveryReauthorization(@Param("id") id: string, @Param("authorizationId") authorizationId: string, @Body() body: { reason?: unknown }, @CurrentUser() user: AuthenticatedUser) {
    return this.projects.revokeAccountRecoveryReauthorization(id, authorizationId, user.sub, body);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Get(":id/account-recovery-reauthorizations")
  listAccountRecoveryReauthorizations(@Param("id") id: string) {
    return this.projects.listAccountRecoveryReauthorizations(id);
  }

  /** One owner-approved e-mail activation of a submitted account (account-activation-authorization.ts); it starts nothing. */
  @Roles(UserRole.admin, UserRole.operator)
  @Post(":id/account-activation-authorizations")
  createAccountActivationAuthorization(@Param("id") id: string, @Body() body: unknown, @CurrentUser() user: AuthenticatedUser) {
    return this.projects.createAccountActivationAuthorization(id, user.sub, body);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post(":id/account-activation-authorizations/:authorizationId/revoke")
  revokeAccountActivationAuthorization(@Param("id") id: string, @Param("authorizationId") authorizationId: string, @Body() body: { reason?: unknown }, @CurrentUser() user: AuthenticatedUser) {
    return this.projects.revokeAccountActivationAuthorization(id, authorizationId, user.sub, body);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Get(":id/account-activation-authorizations")
  listAccountActivationAuthorizations(@Param("id") id: string) {
    return this.projects.listAccountActivationAuthorizations(id);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post(":id/start")
  start(@Param("id") id: string, @Body() body: StartProjectDto, @CurrentUser() user: AuthenticatedUser) {
    return this.projects.start(id, user.sub, body);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post(":id/pause")
  pause(@Param("id") id: string, @CurrentUser() user: AuthenticatedUser) {
    return this.projects.pause(id, user.sub);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post(":id/resume")
  resume(@Param("id") id: string, @CurrentUser() user: AuthenticatedUser) {
    return this.projects.resume(id, user.sub);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post(":id/stop")
  stop(@Param("id") id: string, @CurrentUser() user: AuthenticatedUser) {
    return this.projects.stop(id, user.sub);
  }
}
