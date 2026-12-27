import { Body, Controller, Get, Param, Post, Query, UseGuards } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import type { AuthenticatedUser } from "../common/authenticated-request";
import { CurrentUser } from "../common/current-user.decorator";
import { JwtAuthGuard } from "../common/jwt-auth.guard";
import { Roles } from "../common/roles.decorator";
import { RolesGuard } from "../common/roles.guard";
import { SiteChecksService, type RepairReviewDto } from "./site-checks.service";

@UseGuards(JwtAuthGuard, RolesGuard)
@Controller("site-checks")
export class SiteChecksController {
  constructor(private readonly siteChecks: SiteChecksService) {}

  @Get()
  list(@Query("status") status?: string, @Query("siteId") siteId?: string) {
    return this.siteChecks.list({ status, siteId });
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("errors/:errorId/diagnose")
  diagnoseError(@Param("errorId") errorId: string) {
    return this.siteChecks.diagnoseError(errorId);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post(":checkRunId/repair/approve")
  approveRepair(@Param("checkRunId") checkRunId: string, @Body() body: RepairReviewDto, @CurrentUser() user: AuthenticatedUser) {
    return this.siteChecks.approveRepair(checkRunId, body, user.sub);
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post(":checkRunId/repair/reject")
  rejectRepair(@Param("checkRunId") checkRunId: string, @Body() body: RepairReviewDto, @CurrentUser() user: AuthenticatedUser) {
    return this.siteChecks.rejectRepair(checkRunId, body, user.sub);
  }

}
