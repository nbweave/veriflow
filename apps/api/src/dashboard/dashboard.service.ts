import { VERIFIED_PUBLIC_ATTEMPT_WHERE, summarizeVerifiedPublicAttempts } from "../platform/verified-public-summary";
import { Injectable } from "@nestjs/common";
import { Prisma, ProjectStatus } from "@prisma/client";
import { QueueService } from "../common/queue.service";
import { PLACEMENT_PROXY_AVAILABILITY_WHERE } from "../common/proxy-pool-eligibility";
import { PlacementReadService } from "../placements/placement-read.service";
import { PrismaService } from "../prisma/prisma.service";
import { getMvp2Readiness } from "../readiness/mvp2-readiness";
import { getMvp5Readiness } from "../readiness/mvp5-readiness";
import {
  buildCandidateDecisionLog,
  summarizeConfirmedPublicLinkFunnel,
  type CandidateDecisionLogInput
} from "../sites/candidate-decision-log";

@Injectable()
export class DashboardService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: QueueService,
    private readonly placementReads: PlacementReadService,
  ) {}

  async get() {
    const [
      activeProjects,
      executionSummary,
      activeSites,
      automationAllowedSites,
      brokenSites,
      placedSiteSummary,
      siteMetrics,
      problematicSites,
      recentLegacyErrors,
      recentCanonicalErrors,
      mvp2Readiness,
      queueHealth,
      cooldownDelayedJobs,
      learningSites,
      learningCooldownSites,
      learningTerminalBlockedSites,
      candidateDecisionRows,
      placementReadyProxyEndpoints,
      failedProxyEndpoints,
      totalProxyEndpoints,
      verifiedPublicAttempts
    ] = await Promise.all([
      this.prisma.project.count({ where: buildClientProjectWhere([ProjectStatus.queued, ProjectStatus.running]) }),
      this.placementReads.executionSummary(),
      this.prisma.site.count({ where: { status: "active" } }),
      this.prisma.site.count({ where: { status: "active", automationAllowed: true } }),
      this.prisma.site.count({ where: { status: "broken" } }),
      this.placementReads.placedSiteSummary(),
      this.prisma.siteMetrics.findMany({
        select: { totalRuns: true, successfulRuns: true, averageDurationMs: true }
      }),
      this.prisma.site.findMany({
        where: {
          OR: [{ errorStreak: { gt: 0 } }, { metrics: { failedRuns: { gt: 0 } } }]
        },
        take: 8,
        orderBy: [{ errorStreak: "desc" }, { updatedAt: "desc" }],
        select: {
          id: true,
          domain: true,
          status: true,
          errorStreak: true,
          metrics: {
            select: {
              totalRuns: true,
              successfulRuns: true,
              failedRuns: true,
              averageDurationMs: true,
              lastOutcome: true,
              lastRunAt: true
            }
          }
        }
      }),
      this.prisma.errorRecord.findMany({
        take: 10,
        orderBy: { createdAt: "desc" },
        include: { project: true, site: true, job: true }
      }),
      this.placementReads.canonicalFailures(undefined, 10),
      getMvp2Readiness(this.prisma, {
        target: Number(process.env.MVP2_SITE_TARGET ?? 20),
        maxSmokeAgeDays: Number(process.env.MVP2_MAX_SMOKE_AGE_DAYS ?? 14)
      }),
      this.queue.getCanonicalQueueHealth(),
      this.prisma.job.count({
        where: {
          status: { in: ["queued", "retrying"] },
          site: {
            disabledUntil: {
              gt: new Date()
            }
          }
        }
      }),
      this.prisma.siteIntakeCandidate.count({ where: { learningAttempts: { some: { status: { in: ["queued", "preparing", "queued_job", "running", "awaiting_verification"] } } } } }),
      this.prisma.siteIntakeCandidate.count({ where: { learningAttempts: { some: { status: "cooldown" } } } }),
      this.prisma.siteIntakeCandidate.count({ where: { learningAttempts: { some: { status: "terminal_blocked" } } } }),
      this.prisma.siteIntakeCandidate.findMany({
        select: {
          id: true,
          domain: true,
          status: true,
          testStatus: true,
          analysis: true,
          updatedAt: true
        },
        orderBy: [{ domain: "asc" }, { id: "asc" }]
      }),
      this.prisma.proxyEndpoint.count({ where: PLACEMENT_PROXY_AVAILABILITY_WHERE }),
      this.prisma.proxyEndpoint.count({ where: { status: "failed" } }),
      this.prisma.proxyEndpoint.count(),
      this.prisma.placementConveyorAttempt.findMany({
        where: VERIFIED_PUBLIC_ATTEMPT_WHERE,
        select: { siteId: true, placementEvidenceId: true, operatorInterventions: true },
      })
    ]);
    const mvp5Readiness = await getMvp5Readiness(this.prisma, { scalingPolicy: queueHealth.policy });
    const candidateDecisionData = buildDashboardCandidateDecisionData(candidateDecisionRows, {
      target: mvp5Readiness.target.targetLinksPerProject,
      confirmedPublicLinks: mvp5Readiness.counts.verifiedPublicPlacementSites
    });
    const recentErrors = [...recentLegacyErrors, ...recentCanonicalErrors]
      .sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime())
      .slice(0, 10);

    return {
      activeProjects,
      verifiedPublic: summarizeVerifiedPublicAttempts(verifiedPublicAttempts),
      jobs: executionSummary,
      queueHealth: {
        ...queueHealth,
        snapshot: {
          ...queueHealth.snapshot,
          cooldownDelayedJobs
        }
      },
      sites: {
        active: activeSites,
        automationAllowed: automationAllowedSites,
        broken: brokenSites,
        placed: placedSiteSummary.placedSiteCount,
        externalPlaced: placedSiteSummary.externalPlacedSiteCount,
        internalPlaced: placedSiteSummary.internalPlacedSiteCount,
        publicVerified: mvp5Readiness.counts.verifiedPublicPlacementSites,
        realExternalProductionReady: mvp5Readiness.counts.realExternalRunnableSites,
        realExternalPlacementOnly: mvp5Readiness.counts.realExternalPlacementOnlySites,
        publicNofollow: mvp5Readiness.counts.publicNofollowSites,
        nonIndexable: mvp5Readiness.counts.nonIndexableSites,
        harnessProductionReady: mvp5Readiness.counts.harnessRunnableSites,
        learning: learningSites,
        cooldown: learningCooldownSites,
        terminalBlocked: learningTerminalBlockedSites
      },
      placements: placedSiteSummary.succeededPlacementRows,
      placedSiteSummary,
      candidateDecisionLog: candidateDecisionData.log,
      confirmedPublicLinkFunnel: candidateDecisionData.funnel,
      resources: summarizeDashboardResources({
        placementReadyProxyEndpoints,
        failedProxyEndpoints,
        totalProxyEndpoints
      }),
      runtime: summarizeRuntime(siteMetrics),
      mvp2Readiness,
      mvp5Readiness,
      problematicSites: problematicSites
        .map((site) => ({
          ...site,
          successRate: site.metrics?.totalRuns ? Math.round((site.metrics.successfulRuns / site.metrics.totalRuns) * 1000) / 10 : null
        })),
      recentErrors
    };
  }
}

export function summarizeDashboardResources(input: {
  placementReadyProxyEndpoints: number;
  failedProxyEndpoints: number;
  totalProxyEndpoints: number;
}) {
  return {
    proxies: {
      active: input.placementReadyProxyEndpoints,
      failed: input.failedProxyEndpoints,
      total: input.totalProxyEndpoints
    }
  };
}

export function buildDashboardCandidateDecisionData(
  candidates: CandidateDecisionLogInput[],
  input: { target: number; confirmedPublicLinks: number }
) {
  const entries = buildCandidateDecisionLog(candidates);
  return {
    log: {
      version: 1 as const,
      total: entries.length,
      entries
    },
    funnel: summarizeConfirmedPublicLinkFunnel(entries, input)
  };
}

export function buildClientProjectWhere(statuses: ProjectStatus[]): Prisma.ProjectWhereInput {
  return {
    status: { in: statuses },
    NOT: {
      jobs: {
        some: {
          selectionReason: {
            startsWith: "scenario_smoke:"
          }
        }
      }
    }
  };
}

function summarizeRuntime(metrics: Array<{ totalRuns: number; successfulRuns: number; averageDurationMs: number | null }>) {
  const totalRuns = metrics.reduce((sum, item) => sum + item.totalRuns, 0);
  const successfulRuns = metrics.reduce((sum, item) => sum + item.successfulRuns, 0);
  const durationWeight = metrics.reduce((sum, item) => sum + (item.averageDurationMs ?? 0) * item.totalRuns, 0);
  const durationRuns = metrics.reduce((sum, item) => sum + (item.averageDurationMs === null ? 0 : item.totalRuns), 0);

  return {
    totalRuns,
    successRate: totalRuns > 0 ? Math.round((successfulRuns / totalRuns) * 1000) / 10 : null,
    averageDurationMs: durationRuns > 0 ? Math.round(durationWeight / durationRuns) : null
  };
}
