import { Body, Controller, Get, Headers, Param, Post, UseGuards } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import type { AuthenticatedUser } from "../common/authenticated-request";
import { CurrentUser } from "../common/current-user.decorator";
import { JwtAuthGuard } from "../common/jwt-auth.guard";
import { Roles } from "../common/roles.decorator";
import { RolesGuard } from "../common/roles.guard";
import type { PublicVerificationCorrectiveRecoveryFence } from "./platform-placement-fulfillment-durable";
import { ControlPlacementConveyorInput, PlatformConveyorService, SubmitPlacementConveyorInput } from "./platform-conveyor.service";

@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.admin, UserRole.operator)
@Controller("placement-conveyors")
export class PlatformConveyorController {
  constructor(private readonly conveyors: PlatformConveyorService) {}

  @Post()
  submit(@Body() body: SubmitPlacementConveyorInput, @Headers("idempotency-key") idempotencyKey: string | undefined, @CurrentUser() user: AuthenticatedUser) {
    return this.conveyors.submitOperatorCanary(body, idempotencyKey, user.sub);
  }

  @Get(":id")
  inspect(@Param("id") id: string) { return this.conveyors.inspect(id); }

  @Post("reconciliation/:runId/recover")
  recoverReadOnlyReconciliation(@Param("runId") runId: string, @Body() body: { reason: string }, @CurrentUser() user: AuthenticatedUser) {
    return this.conveyors.recoverReadOnlyReconciliation(runId, body.reason, user.sub);
  }

  @Post("public-verification/:runId/recover")
  recoverReadOnlyPublicVerification(
    @Param("runId") runId: string,
    @Body() body: { reason: string; correctiveFence?: PublicVerificationCorrectiveRecoveryFence },
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.conveyors.recoverReadOnlyPublicVerification(runId, body.reason, user.sub, body.correctiveFence);
  }

  @Post("public-verification/:runId/reconcile-certified-replay")
  reconcileVerifiedReplayCertification(
    @Param("runId") runId: string,
    @Body() body: { reason: string },
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.conveyors.reconcileVerifiedReplayCertification(runId, body.reason, user.sub);
  }

  @Post("handoff/:runId/start")
  startSupervisedBrowserHandoff(@Param("runId") runId: string, @Body() body: { reason: string }, @CurrentUser() user: AuthenticatedUser) {
    return this.conveyors.startSupervisedBrowserHandoff(runId, body.reason, user.sub);
  }

  @Post("handoff/:runId/complete")
  completeSupervisedBrowserHandoff(@Param("runId") runId: string, @Body() body: { publicUrl: string; reason: string }, @CurrentUser() user: AuthenticatedUser) {
    return this.conveyors.completeSupervisedBrowserHandoff(runId, body.publicUrl, body.reason, user.sub);
  }

  @Post("handoff/:runId/cancel")
  cancelSupervisedBrowserHandoff(@Param("runId") runId: string, @Body() body: { reason: string }, @CurrentUser() user: AuthenticatedUser) {
    return this.conveyors.cancelSupervisedBrowserHandoff(runId, body.reason, user.sub);
  }

  @Post(":id/control")
  control(@Param("id") id: string, @Body() body: ControlPlacementConveyorInput, @CurrentUser() user: AuthenticatedUser) { return this.conveyors.control(id, body, user.sub); }
}
