import { Controller, Get, Post, Query, UseGuards } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { JwtAuthGuard } from "../common/jwt-auth.guard";
import { Roles } from "../common/roles.decorator";
import { RolesGuard } from "../common/roles.guard";
import { JobsService } from "./jobs.service";
import { StaleJobRecoveryService } from "./stale-job-recovery.service";

@UseGuards(JwtAuthGuard, RolesGuard)
@Controller("jobs")
export class JobsController {
  constructor(
    private readonly jobs: JobsService,
    private readonly staleRecovery: StaleJobRecoveryService
  ) {}

  @Get()
  list(@Query("projectId") projectId?: string, @Query("includeSmoke") includeSmoke?: string) {
    return this.jobs.list(projectId, includeSmoke === "true");
  }

  @Get("canonical")
  canonical(@Query("projectId") projectId?: string) { return this.jobs.listCanonical(projectId); }

  @Roles(UserRole.admin, UserRole.operator)
  @Post("recover-stale")
  recoverStale() {
    return this.staleRecovery.recoverNow();
  }
}
