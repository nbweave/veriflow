import { Body, Controller, Get, Param, Patch, Post, UseGuards } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import type { AuthenticatedUser } from "../common/authenticated-request";
import { CurrentUser } from "../common/current-user.decorator";
import { JwtAuthGuard } from "../common/jwt-auth.guard";
import { Roles } from "../common/roles.decorator";
import { RolesGuard } from "../common/roles.guard";
import { IntegrationChecksService } from "./integration-checks.service";
import { CreateSettingsUserDto, UpdateSettingsUserDto } from "./settings-user.dto";
import { SettingsService } from "./settings.service";

@UseGuards(JwtAuthGuard, RolesGuard)
@Controller("settings")
export class SettingsController {
  constructor(
    private readonly settings: SettingsService,
    private readonly integrationChecks: IntegrationChecksService
  ) {}

  @Roles(UserRole.admin, UserRole.operator, UserRole.viewer)
  @Get()
  get() {
    return this.settings.getRuntimeStatus();
  }

  @Roles(UserRole.admin, UserRole.operator, UserRole.viewer)
  @Get("integrations/check")
  checkIntegrations() {
    return this.integrationChecks.checkAll();
  }

  @Roles(UserRole.admin, UserRole.operator, UserRole.viewer)
  @Get("users")
  users() {
    return this.settings.listUsers();
  }

  @Roles(UserRole.admin)
  @Post("users")
  createUser(@Body() body: CreateSettingsUserDto, @CurrentUser() user: AuthenticatedUser) {
    return this.settings.createUser(body, user.sub);
  }

  @Roles(UserRole.admin)
  @Patch("users/:id")
  updateUser(@Param("id") id: string, @Body() body: UpdateSettingsUserDto, @CurrentUser() user: AuthenticatedUser) {
    return this.settings.updateUser(id, body, user.sub);
  }
}
