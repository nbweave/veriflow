import { Controller, Get, Param, Post, Query, Res, UseGuards } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import type { Response } from "express";
import { CurrentUser } from "../common/current-user.decorator";
import type { AuthenticatedUser } from "../common/authenticated-request";
import { JwtAuthGuard } from "../common/jwt-auth.guard";
import { Roles } from "../common/roles.decorator";
import { RolesGuard } from "../common/roles.guard";
import { ReportsService } from "./reports.service";

@UseGuards(JwtAuthGuard, RolesGuard)
@Controller()
export class ReportsController {
  constructor(private readonly reports: ReportsService) {}

  @Get("reports")
  list(@Query("includeSmoke") includeSmoke?: string) {
    return this.reports.list(includeSmoke === "true");
  }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("projects/:projectId/reports")
  create(@Param("projectId") projectId: string, @CurrentUser() user: AuthenticatedUser) {
    return this.reports.createProjectReport(projectId, user.sub);
  }

  @Get("reports/:id/download")
  async download(@Param("id") id: string, @Res() response: Response) {
    const report = await this.reports.getDownload(id);
    response.download(report.filePath);
  }
}
