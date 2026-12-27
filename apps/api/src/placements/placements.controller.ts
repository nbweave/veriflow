import { Controller, Get, Query, UseGuards } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { JwtAuthGuard } from "../common/jwt-auth.guard";
import { Roles } from "../common/roles.decorator";
import { RolesGuard } from "../common/roles.guard";
import { PlacementsService } from "./placements.service";

@UseGuards(JwtAuthGuard, RolesGuard)
@Controller("placements")
export class PlacementsController {
  constructor(private readonly placements: PlacementsService) {}

  @Roles(UserRole.admin, UserRole.operator)
  @Get("parity")
  parity(@Query("projectId") projectId?: string) {
    return this.placements.parity(projectId);
  }

  @Get()
  list(@Query("projectId") projectId?: string, @Query("includeSmoke") includeSmoke?: string) {
    return this.placements.list(projectId, includeSmoke === "true");
  }
}
