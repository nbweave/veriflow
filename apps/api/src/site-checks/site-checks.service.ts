import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Prisma, SiteCheckStatus, SiteCheckTrigger } from "@prisma/client";
import { AuditService } from "../common/audit.service";
import { buildWriterStamp } from "../common/m1-writer-ownership";
import { QueueService } from "../common/queue.service";
import { classifyError } from "../diagnostics/error-diagnostics";
import { PrismaService } from "../prisma/prisma.service";
import { createScenarioSmokeJob, ScenarioSmokeJobError } from "../sites/scenario-smoke-job";
import { internalScenarioMode } from "../sites/internal-scenario-binding";

const SITE_CHECK_JOB_WRITER = buildWriterStamp("site-checks-service");

export interface CreateSiteCheckDto {
  targetUrl: string;
  anchor?: string;
  description?: string;
  timeoutSeconds?: number;
  trigger?: SiteCheckTrigger;
  scheduledFor?: string;
}

export interface QueueDueSiteChecksDto {
  targetUrl: string;
  anchor?: string;
  description?: string;
  maxAgeHours?: number;
  limit?: number;
}

export interface RepairReviewDto {
  note?: string;
}

@Injectable()
export class SiteChecksService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: QueueService,
    private readonly config: ConfigService,
    private readonly audit: AuditService
  ) {}

  list(input: { status?: string; siteId?: string } = {}) {
    return this.prisma.siteCheckRun.findMany({
      where: {
        status: parseOptionalStatus(input.status),
        siteId: input.siteId
      },
      orderBy: [{ createdAt: "desc" }],
      include: {
        site: true,
        scenario: true,
        job: true,
        errorRecord: true
      },
      take: 200
    });
  }

  async createForSite(siteId: string, input: CreateSiteCheckDto) {
    if (!isValidHttpUrl(input.targetUrl)) throw new BadRequestException("targetUrl must include http:// or https://");
    const timeoutSeconds = input.timeoutSeconds ?? 180;
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 30 || timeoutSeconds > 900) {
      throw new BadRequestException("timeoutSeconds must be an integer from 30 to 900");
    }
    await this.queue.assertCanAcceptPlacementJobs(1);

    const scenario = await this.prisma.siteScenario.findFirst({
      where: {
        siteId,
        status: "active",
        lastSmokeStatus: "succeeded"
      },
      orderBy: [{ version: "desc" }, { updatedAt: "desc" }],
      include: { site: true }
    });
    if (!scenario) throw new NotFoundException("Site has no active scenario with passed smoke");
    if (internalScenarioMode(scenario.schema)) {
      throw new BadRequestException("Internal probe-only and mapping-only scenarios cannot be used for site checks");
    }
    assertCheckableSite(scenario.site);

    let created;
    try {
      created = await this.prisma.$transaction(async (tx) => {
        const check = await tx.siteCheckRun.create({
          data: {
            siteId,
            scenarioId: scenario.id,
            trigger: input.trigger ?? "manual",
            status: "queued",
            scheduledFor: parseOptionalDate(input.scheduledFor) ?? new Date()
          }
        });
        const smoke = await createScenarioSmokeJob(tx, scenario, {
          targetUrl: input.targetUrl,
          anchor: input.anchor,
          description: input.description,
          timeoutSeconds,
          projectNumber: `CHECK-${sanitizeProjectNumber(scenario.site.domain)}-${Date.now()}`,
          updateScenarioSmoke: false
        });
        await tx.job.update({
          where: { id: smoke.job.id },
          data: {
            selectionReason: `site_check:${check.id};scenario_smoke:${scenario.id}`,
            purpose: "site_check",
            ...SITE_CHECK_JOB_WRITER,
          }
        });
        const updatedCheck = await tx.siteCheckRun.update({
          where: { id: check.id },
          data: { jobId: smoke.job.id },
          include: { site: true, scenario: true, job: true }
        });

        return { check: updatedCheck, project: smoke.project, job: smoke.job };
      });
    } catch (error) {
      if (error instanceof ScenarioSmokeJobError) throw new BadRequestException(error.message);
      throw error;
    }

    await this.queue.addPlacementJob(created.job.id, { priority: Math.max(1, 100 - created.job.priority) });
    return created;
  }

  async queueDue(input: QueueDueSiteChecksDto) {
    if (!isValidHttpUrl(input.targetUrl)) throw new BadRequestException("targetUrl must include http:// or https://");
    const limit = input.limit ?? 20;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new BadRequestException("limit must be an integer from 1 to 100");
    }
    const maxAgeHours = input.maxAgeHours ?? 24;
    if (!Number.isFinite(maxAgeHours) || maxAgeHours < 1 || maxAgeHours > 24 * 30) {
      throw new BadRequestException("maxAgeHours must be from 1 to 720");
    }

    const cutoff = new Date(Date.now() - maxAgeHours * 60 * 60 * 1000);
    const sites = await this.prisma.site.findMany({
      where: {
        status: "active",
        automationAllowed: true,
        executorType: "playwright",
        AND: [
          { OR: [{ lastCheckedAt: null }, { lastCheckedAt: { lt: cutoff } }] },
          { OR: [{ disabledUntil: null }, { disabledUntil: { lte: new Date() } }] }
        ]
      },
      orderBy: [{ priority: "desc" }, { domain: "asc" }],
      include: {
        scenarios: {
          where: { status: "active", lastSmokeStatus: "succeeded" },
          orderBy: [{ version: "desc" }, { updatedAt: "desc" }],
          take: 1
        }
      },
      take: limit
    });

    const queued = [];
    const failed = [];
    for (const site of sites) {
      if (!site.scenarios.length) continue;
      try {
        const result = await this.createForSite(site.id, {
          targetUrl: input.targetUrl,
          anchor: input.anchor,
          description: input.description,
          timeoutSeconds: 180,
          trigger: "scheduled"
        });
        queued.push({ siteId: site.id, domain: site.domain, checkRunId: result.check.id, jobId: result.job.id });
      } catch (error) {
        failed.push({ siteId: site.id, domain: site.domain, reason: error instanceof Error ? error.message : "unknown_error" });
      }
    }

    return { selected: sites.length, queued, failed };
  }

  async diagnoseError(errorId: string) {
    const error = await this.prisma.errorRecord.findUnique({ where: { id: errorId } });
    if (!error) throw new NotFoundException("Error record not found");
    const diagnostic = await classifyError(
      {
        stage: error.stage,
        message: error.message,
        type: error.type,
        context: isRecord(error.context) ? (error.context as Record<string, unknown>) : null,
        htmlFragment: error.htmlFragment
      },
      this.config
    );

    return this.prisma.errorRecord.update({
      where: { id: errorId },
      data: {
        diagnosticClass: diagnostic.diagnosticClass,
        repairRecommendation: diagnostic.repairRecommendation,
        repairRecommendationReason: diagnostic.repairRecommendationReason,
        diagnosticsSource: diagnostic.diagnosticsSource,
        diagnosedAt: new Date(),
        htmlFragment: diagnostic.htmlFragment
      }
    });
  }

  async approveRepair(checkRunId: string, input: RepairReviewDto, userId?: string) {
    const check = await this.prisma.siteCheckRun.findUnique({
      where: { id: checkRunId },
      include: { site: true }
    });
    if (!check) throw new NotFoundException("Site check run not found");
    if (!check.repairRecommendation || check.repairRecommendation === "none") {
      throw new BadRequestException("Check run has no repair recommendation to approve");
    }
    const recommendation = check.repairRecommendation;

    const reviewedAt = new Date();
    const result = await this.prisma.$transaction(async (tx) => {
      const updatedCheck = await tx.siteCheckRun.update({
        where: { id: checkRunId },
        data: {
          repairReviewStatus: shouldApplySiteStatus(recommendation) ? "applied" : "approved",
          repairReviewNote: input.note,
          repairReviewedBy: userId,
          repairReviewedAt: reviewedAt
        },
        include: { site: true, scenario: true, job: true, errorRecord: true }
      });

      if (recommendation === "disable_site") {
        await tx.site.update({
          where: { id: check.siteId },
          data: {
            status: "broken",
            notes: appendSiteNote(check.site.notes, `MVP3 repair approved: disable_site. ${input.note ?? ""}`.trim())
          }
        });
        await tx.siteStatusHistory.create({
          data: {
            siteId: check.siteId,
            from: check.site.status,
            to: "broken",
            reason: input.note ?? "MVP3 repair approved: disable_site"
          }
        });
      }

      if (recommendation === "manual_review") {
        await tx.site.update({
          where: { id: check.siteId },
          data: {
            status: "manual_review",
            notes: appendSiteNote(check.site.notes, `MVP3 repair approved: manual_review. ${input.note ?? ""}`.trim())
          }
        });
        await tx.siteStatusHistory.create({
          data: {
            siteId: check.siteId,
            from: check.site.status,
            to: "manual_review",
            reason: input.note ?? "MVP3 repair approved: manual_review"
          }
        });
      }

      return updatedCheck;
    });

    await this.audit.write({
      userId,
      action: "site_check.repair.approve",
      entity: "SiteCheckRun",
      entityId: checkRunId,
      metadata: { recommendation, note: input.note }
    });

    return result;
  }

  async rejectRepair(checkRunId: string, input: RepairReviewDto, userId?: string) {
    const check = await this.prisma.siteCheckRun.findUnique({ where: { id: checkRunId } });
    if (!check) throw new NotFoundException("Site check run not found");
    if (!check.repairRecommendation || check.repairRecommendation === "none") {
      throw new BadRequestException("Check run has no repair recommendation to reject");
    }

    const result = await this.prisma.siteCheckRun.update({
      where: { id: checkRunId },
      data: {
        repairReviewStatus: "rejected",
        repairReviewNote: input.note,
        repairReviewedBy: userId,
        repairReviewedAt: new Date()
      },
      include: { site: true, scenario: true, job: true, errorRecord: true }
    });

    await this.audit.write({
      userId,
      action: "site_check.repair.reject",
      entity: "SiteCheckRun",
      entityId: checkRunId,
      metadata: { recommendation: check.repairRecommendation, note: input.note }
    });

    return result;
  }
}

function assertCheckableSite(site: { automationAllowed: boolean; executorType: string; disabledUntil: Date | null }) {
  if (!site.automationAllowed) throw new BadRequestException("Site automation must be allowed before check");
  if (site.executorType !== "playwright") throw new BadRequestException("Only Playwright sites can be checked");
  if (site.disabledUntil && site.disabledUntil.getTime() > Date.now()) {
    throw new BadRequestException(`Site is disabled until ${site.disabledUntil.toISOString()}`);
  }
}

function isValidHttpUrl(input: string): boolean {
  try {
    const url = new URL(input);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function parseOptionalDate(input: string | null | undefined): Date | undefined {
  if (!input) return undefined;
  const date = new Date(input);
  if (Number.isNaN(date.getTime())) throw new BadRequestException("scheduledFor must be a valid date");
  return date;
}

function sanitizeProjectNumber(input: string): string {
  return input.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-|-$/g, "").slice(0, 48) || "site";
}

function parseOptionalStatus(input: string | undefined): SiteCheckStatus | undefined {
  if (!input) return undefined;
  if (Object.values(SiteCheckStatus).includes(input as SiteCheckStatus)) return input as SiteCheckStatus;
  throw new BadRequestException("Unsupported site check status");
}

function shouldApplySiteStatus(recommendation: string) {
  return recommendation === "disable_site" || recommendation === "manual_review";
}

function appendSiteNote(existing: string | null, note: string): string {
  return [existing, note].filter(Boolean).join("\n");
}

function isRecord(input: Prisma.JsonValue | null) {
  return Boolean(input) && typeof input === "object" && !Array.isArray(input);
}
