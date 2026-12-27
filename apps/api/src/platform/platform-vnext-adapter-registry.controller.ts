import { Body, Controller, Get, Param, Post, UseGuards } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import type { AuthenticatedUser } from "../common/authenticated-request";
import { CurrentUser } from "../common/current-user.decorator";
import { JwtAuthGuard } from "../common/jwt-auth.guard";
import { Roles } from "../common/roles.decorator";
import { RolesGuard } from "../common/roles.guard";
import { LoginProofApprovalDto, LoginProofEntrypointEvidenceDto, VNextAdapterDecisionDto } from "./platform-vnext-adapter-registry.dto";
import { PlatformVNextAdapterRegistryService } from "./platform-vnext-adapter-registry.service";

@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.admin, UserRole.operator, UserRole.viewer)
@Controller("vnext-adapter-registry")
export class PlatformVNextAdapterRegistryController {
  constructor(private readonly registry: PlatformVNextAdapterRegistryService) {}

  @Get()
  list() { return this.registry.list(); }

  /** Root1780 LOGIN_PROOF_ONLY: produce the platform-observed login-form evidence of the exact bound proof subject. */
  @Post("login-proof/sites/:siteId/entrypoint-evidence")
  @Roles(UserRole.admin, UserRole.operator)
  recordLoginProofEntrypoint(@Param("siteId") siteId: string, @Body() body: LoginProofEntrypointEvidenceDto, @CurrentUser() actor: AuthenticatedUser) {
    return this.registry.recordLoginProofEntrypoint(siteId, body.accountRef, actor);
  }

  /** Root1780 LOGIN_PROOF_ONLY: one per-credential, one-shot, expiring approval; never a placement/registration route. */
  @Post("login-proof/sites/:siteId/approvals")
  @Roles(UserRole.admin, UserRole.operator)
  approveLoginProof(@Param("siteId") siteId: string, @Body() body: LoginProofApprovalDto, @CurrentUser() actor: AuthenticatedUser) {
    return this.registry.approveLoginProof(siteId, body, actor);
  }

  @Post("login-proof/approvals/:approvalId/revoke")
  @Roles(UserRole.admin, UserRole.operator)
  revokeLoginProof(@Param("approvalId") approvalId: string, @Body() body: VNextAdapterDecisionDto, @CurrentUser() actor: AuthenticatedUser) {
    return this.registry.revokeLoginProof(approvalId, body.reason, actor);
  }

  @Get(":adapterVersionId")
  inspect(@Param("adapterVersionId") adapterVersionId: string) { return this.registry.inspect(adapterVersionId); }

  @Post(":adapterVersionId/approve")
  @Roles(UserRole.admin, UserRole.operator)
  approve(@Param("adapterVersionId") adapterVersionId: string, @Body() body: VNextAdapterDecisionDto, @CurrentUser() actor: AuthenticatedUser) {
    return this.registry.approve(adapterVersionId, body.reason, actor);
  }

  @Post(":adapterVersionId/reject")
  @Roles(UserRole.admin, UserRole.operator)
  reject(@Param("adapterVersionId") adapterVersionId: string, @Body() body: VNextAdapterDecisionDto, @CurrentUser() actor: AuthenticatedUser) {
    return this.registry.reject(adapterVersionId, body.reason, actor);
  }

  @Post(":adapterVersionId/revoke")
  @Roles(UserRole.admin, UserRole.operator)
  revoke(@Param("adapterVersionId") adapterVersionId: string, @Body() body: VNextAdapterDecisionDto, @CurrentUser() actor: AuthenticatedUser) {
    return this.registry.revoke(adapterVersionId, body.reason, actor);
  }
}
