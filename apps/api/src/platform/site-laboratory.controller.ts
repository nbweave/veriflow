import { BadRequestException, Body, Controller, Get, Param, Post, Query, UseGuards } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import type { AuthenticatedUser } from "../common/authenticated-request";
import { CurrentUser } from "../common/current-user.decorator";
import { JwtAuthGuard } from "../common/jwt-auth.guard";
import { Roles } from "../common/roles.decorator";
import { RolesGuard } from "../common/roles.guard";
import type { FactoryHttpBatchSelectionPreviewInput } from "./platform-adapter-factory.service";
import { SiteLaboratoryService } from "./site-laboratory.service";

@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.admin, UserRole.operator, UserRole.viewer)
@Controller("site-laboratory")
export class SiteLaboratoryController {
  constructor(private readonly laboratory: SiteLaboratoryService) {}

  @Get()
  readModel(@Query("limit") limit?: string, @Query("offset") offset?: string, @Query("search") search?: string, @Query("state") state?: string) {
    return this.laboratory.readModel({ limit: limit === undefined ? undefined : Number(limit), offset: offset === undefined ? undefined : Number(offset), search, state });
  }

  @Post("preview")
  @Roles(UserRole.admin, UserRole.operator)
  preview(@Body() body: FactoryHttpBatchSelectionPreviewInput) {
    return this.laboratory.preview(body);
  }

  @Post("runs")
  @Roles(UserRole.admin, UserRole.operator)
  start(@Body() body: unknown, @CurrentUser() user: AuthenticatedUser) {
    return this.laboratory.start(body, user);
  }

  @Post("runs/:kind/:id/control")
  @Roles(UserRole.admin, UserRole.operator)
  control(@Param("kind") kind: string, @Param("id") id: string, @Body() body: unknown, @CurrentUser() user: AuthenticatedUser) {
    return this.laboratory.control(kind, id, body, user);
  }

  @Post("adapters/:adapterVersionId/:action")
  @Roles(UserRole.admin, UserRole.operator)
  decideAdapter(
    @Param("adapterVersionId") adapterVersionId: string,
    @Param("action") action: string,
    @Body() body: { reason?: unknown },
    @CurrentUser() user: AuthenticatedUser,
  ) {
    if (action !== "approve" && action !== "reject") throw new BadRequestException("SITE_LABORATORY_ADAPTER_ACTION_INVALID");
    return this.laboratory.decideAdapter(adapterVersionId, action, typeof body?.reason === "string" ? body.reason : "", user);
  }
}
