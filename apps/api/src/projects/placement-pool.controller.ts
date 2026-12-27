import { Body, Controller, Get, Param, Post, UseGuards } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { CurrentUser } from "../common/current-user.decorator";
import type { AuthenticatedUser } from "../common/authenticated-request";
import { JwtAuthGuard } from "../common/jwt-auth.guard";
import { Roles } from "../common/roles.decorator";
import { RolesGuard } from "../common/roles.guard";
import { PlacementPoolService } from "./placement-pool.service";

@UseGuards(JwtAuthGuard, RolesGuard)
@Controller("projects/:projectId/placement-pools")
export class PlacementPoolController {
  constructor(private readonly pools: PlacementPoolService) {}
  @Get()
  list(@Param("projectId") projectId: string) { return this.pools.list(projectId); }
  @Roles(UserRole.admin, UserRole.operator)
  @Post()
  start(@Param("projectId") projectId: string, @Body() body: { input?: unknown; idempotencyKey?: unknown }, @CurrentUser() user: AuthenticatedUser) {
    return this.pools.start(projectId, body, user.sub);
  }
  @Roles(UserRole.admin, UserRole.operator)
  @Post(":id/pause")
  pause(@Param("projectId") projectId: string, @Param("id") id: string) { return this.pools.control(projectId, id, "pause"); }
  @Roles(UserRole.admin, UserRole.operator)
  @Post(":id/resume")
  resume(@Param("projectId") projectId: string, @Param("id") id: string) { return this.pools.control(projectId, id, "resume"); }
  @Roles(UserRole.admin, UserRole.operator)
  @Post(":id/stop")
  stop(@Param("projectId") projectId: string, @Param("id") id: string) { return this.pools.control(projectId, id, "stop"); }
}
