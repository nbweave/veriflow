import type { PrismaClient } from "@prisma/client";
import { resolveStaleJobRecovery } from "../jobs/stale-job-recovery";
import { getScenarioSmokeBatchSkipReason } from "../sites/scenario-smoke-batch";
import { hasExplicitSiteMutationPermission } from "../sites/site-mutation-permission";
import {
  hasCoherentSitePublicLinkEvidence,
  hasCoherentSitePersistedOrPublicEvidence,
  type CoherentPublicLinkEvidenceSite,
  type PersistedEvidenceCandidateSite
} from "../sites/site-public-evidence";
import {
  readPlacementSuccessPolicy,
  allowsPersistedFallbackPlacement,
  type PlacementSuccessPolicy
} from "../sites/placement-success-policy";
import { PLACEMENT_PROXY_AVAILABILITY_WHERE } from "../common/proxy-pool-eligibility";
import {
  collectAvailableEmailRuntimeReadinessCounts,
  type EmailRuntimeReadinessScanOptions
} from "./site-centric-e2e-readiness";

export type Mvp2ReadinessIssue = {
  code: string;
  severity: "blocker" | "warning";
  message: string;
  detail?: unknown;
};

export interface Mvp2ReadinessOptions {
  target?: number;
  maxSmokeAgeDays?: number;
  recentErrorLimit?: number;
  retryDelayMs?: number;
  retryStaleBufferMs?: number;
  now?: Date;
  emailRuntimeReadiness?: EmailRuntimeReadinessScanOptions;
}

export async function getMvp2Readiness(
  prisma: Pick<PrismaClient, "site" | "job" | "siteMetrics" | "errorRecord" | "emailAccount" | "proxyEndpoint">,
  options: Mvp2ReadinessOptions = {}
) {
  const placementSuccessPolicy = readPlacementSuccessPolicy();
  const target = options.target ?? 20;
  const maxSmokeAgeDays = options.maxSmokeAgeDays ?? 14;
  const recentErrorLimit = options.recentErrorLimit ?? 25;
  const retryDelayMs = options.retryDelayMs ?? Number(process.env.JOB_RETRY_DELAY_MS ?? 10_000);
  const retryStaleBufferMs = options.retryStaleBufferMs ?? 30_000;
  const now = options.now ?? new Date();

  const [sites, queueCounts, metrics, runningJobs, retryingJobs, recentErrors, emailReadiness, activeProxyEndpoints] = await Promise.all([
    prisma.site.findMany({
      include: {
        publicLinkSourceJob: { include: { placement: true } },
        scenarios: {
          orderBy: [{ version: "desc" }, { updatedAt: "desc" }],
          include: {
            intakeCandidates: {
              orderBy: { createdAt: "desc" },
              take: 1,
              select: { id: true, analysis: true }
            }
          }
        },
        metrics: true,
        placements: {
          select: {
            id: true,
            jobId: true,
            siteId: true,
            status: true,
            publicLinkClass: true,
            placedUrl: true,
            job: { select: { id: true, siteId: true, status: true, selectionReason: true } }
          }
        }
      },
      orderBy: [{ priority: "desc" }, { domain: "asc" }]
    }),
    prisma.job.groupBy({
      by: ["status"],
      _count: { _all: true }
    }),
    prisma.siteMetrics.findMany({
      select: { totalRuns: true, successfulRuns: true, failedRuns: true, averageDurationMs: true }
    }),
    prisma.job.findMany({
      where: { status: "running" },
      select: { id: true, projectId: true, siteId: true, attempt: true, maxAttempts: true, startedAt: true, timeoutSeconds: true }
    }),
    prisma.job.findMany({
      where: { status: "retrying" },
      select: { id: true, projectId: true, siteId: true, attempt: true, maxAttempts: true, updatedAt: true, finalReason: true }
    }),
    prisma.errorRecord.findMany({
      take: recentErrorLimit,
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        siteId: true,
        jobId: true,
        stage: true,
        type: true,
        screenshotPath: true,
        tracePath: true,
        logPath: true,
        context: true,
        createdAt: true
      }
    }),
    collectAvailableEmailRuntimeReadinessCounts(prisma, options.emailRuntimeReadiness),
    prisma.proxyEndpoint.count({ where: PLACEMENT_PROXY_AVAILABILITY_WHERE })
  ]);

  const issues: Mvp2ReadinessIssue[] = [];
  const activeAutomationWithoutPermission = sites.filter(
    (site) => site.status === "active" && site.automationAllowed && !hasExplicitSiteMutationPermission(site)
  );
  const automationSites = sites.filter(
    (site) => site.status === "active" && site.automationAllowed && hasExplicitSiteMutationPermission(site)
  );
  const smokeCandidateSites = sites.filter(isSmokeCandidateSite);
  const failedSmokeCandidateSites = sites.filter(isFailedSmokeCandidateSite);
  const runnableSites = automationSites.filter((site) => isMvp2Runnable(site, now, placementSuccessPolicy));
  const playwrightInventorySites = sites.filter((site) => site.executorType === "playwright");
  const playwrightSitesWithScenarios = playwrightInventorySites.filter((site) => site.scenarios.length > 0);
  const automationBlockedPlaywrightSites = playwrightInventorySites.filter(
    (site) => ["candidate", "manual_review"].includes(site.status) && !site.automationAllowed
  );
  const automationAllowedWithoutScenario = playwrightInventorySites.filter(
    (site) => site.automationAllowed && ["candidate", "active", "manual_review"].includes(site.status) && site.scenarios.length === 0
  );
  const activeWithoutPassedSmoke = automationSites.filter((site) => !activeScenarios(site).some((scenario) => scenario.lastSmokeStatus === "succeeded"));
  const staleSmokeSites = runnableSites.filter((site) => {
    const scenario = activeScenarios(site).find((candidate) => candidate.lastSmokeStatus === "succeeded");
    if (!scenario?.lastSmokeAt) return true;
    return now.getTime() - scenario.lastSmokeAt.getTime() > maxSmokeAgeDays * 24 * 60 * 60 * 1000;
  });
  const failedSmokeSites = automationSites.filter((site) => activeScenarios(site).some((scenario) => scenario.lastSmokeStatus === "failed"));
  const missingMetricsSites = runnableSites.filter((site) => !site.metrics || site.metrics.totalRuns === 0);
  const runnableRequiringEmail = runnableSites.filter((site) => site.requiresEmail);
  const runnableRequiringProxy = runnableSites.filter((site) => site.requiresProxy);
  const smokeCandidatesRequiringEmail = smokeCandidateSites.filter((site) => site.requiresEmail);
  const smokeCandidatesRequiringProxy = smokeCandidateSites.filter((site) => site.requiresProxy);
  const staleRunningJobs = runningJobs.filter((job) => resolveStaleJobRecovery(job, now).stale);
  const staleRetryingJobs = retryingJobs.filter((job) => isStaleRetryingJob(job, now, retryDelayMs + retryStaleBufferMs));
  const errorsMissingArtifacts = recentErrors.filter(hasMissingErrorArtifacts);

  if (runnableSites.length < target) {
    issues.push({
      code: "mvp2_pool_too_small",
      severity: "blocker",
      message: `MVP2 runnable pool is below target ${target}`,
      detail: { runnableSites: runnableSites.length, target }
    });
  }

  if (activeAutomationWithoutPermission.length > 0) {
    issues.push({
      code: "active_automation_permission_missing",
      severity: "blocker",
      message: "Some active automation sites have provenance labels but no explicit mutation permission",
      detail: activeAutomationWithoutPermission.map((site) => site.domain).slice(0, 50)
    });
  }

  if (runnableSites.length < target && smokeCandidateSites.length === 0) {
    issues.push({
      code: "mvp2_no_smoke_candidates",
      severity: "blocker",
      message: "MVP2 runnable pool is below target and there are no allowed Playwright scenarios ready for smoke",
      detail: {
        playwrightInventorySites: playwrightInventorySites.length,
        playwrightSitesWithScenarios: playwrightSitesWithScenarios.length,
        automationBlockedPlaywrightSites: automationBlockedPlaywrightSites.length,
        automationAllowedWithoutScenario: automationAllowedWithoutScenario.length,
        firstAutomationBlockedDomains: automationBlockedPlaywrightSites.map((site) => site.domain).slice(0, 30),
        firstAutomationAllowedWithoutScenarioDomains: automationAllowedWithoutScenario.map((site) => site.domain).slice(0, 30)
      }
    });
  }

  if (activeWithoutPassedSmoke.length > 0) {
    issues.push({
      code: "active_site_without_passed_smoke",
      severity: "blocker",
      message: "Some active automation sites do not have an active scenario with passed smoke",
      detail: activeWithoutPassedSmoke.map(siteSmokeSummary).slice(0, 50)
    });
  }

  if (failedSmokeSites.length > 0) {
    issues.push({
      code: "failed_smoke_present",
      severity: "warning",
      message: "Some active automation sites have a failed smoke on an active scenario",
      detail: failedSmokeSites.map(siteSmokeSummary).slice(0, 50)
    });
  }

  if (failedSmokeCandidateSites.length > 0) {
    issues.push({
      code: "failed_smoke_candidates_present",
      severity: "warning",
      message: "Some smoke candidate scenarios already failed and are skipped until their maps are updated or MVP2_SMOKE_INCLUDE_FAILED=true is set",
      detail: failedSmokeCandidateSites.map(siteLatestScenarioSummary).slice(0, 50)
    });
  }

  if (staleSmokeSites.length > 0) {
    issues.push({
      code: "stale_smoke",
      severity: "warning",
      message: `Some runnable sites have smoke older than ${maxSmokeAgeDays} days or no smoke timestamp`,
      detail: staleSmokeSites.map(siteSmokeSummary).slice(0, 50)
    });
  }

  if (missingMetricsSites.length > 0) {
    issues.push({
      code: "missing_runtime_metrics",
      severity: "warning",
      message: "Some runnable sites have no recorded runtime metrics yet",
      detail: missingMetricsSites.map((site) => site.domain).slice(0, 50)
    });
  }

  if (
    (runnableRequiringEmail.length > 0 || smokeCandidatesRequiringEmail.length > 0) &&
    emailReadiness.runtimeReadyAvailable === 0
  ) {
    issues.push({
      code: "email_pool_empty_for_mvp2",
      severity: "blocker",
      message: "MVP2 runnable or smoke-candidate sites require email, but no runtime-ready available email accounts exist",
      detail: {
        runnableRequiringEmail: runnableRequiringEmail.map((site) => site.domain).slice(0, 50),
        smokeCandidatesRequiringEmail: smokeCandidatesRequiringEmail.map((site) => site.domain).slice(0, 50),
        availableWithSecretRef: emailReadiness.availableWithSecretRef,
        runtimeReadinessScanned: emailReadiness.runtimeReadinessScanned,
        runtimeReadinessScanTruncated: emailReadiness.runtimeReadinessScanTruncated
      }
    });
  }

  if (
    (runnableRequiringEmail.length > 0 || smokeCandidatesRequiringEmail.length > 0) &&
    emailReadiness.runtimeReadinessScanTruncated
  ) {
    issues.push({
      code: "email_runtime_readiness_scan_truncated",
      severity: "warning",
      message: "Email runtime readiness is a bounded lower-bound count because the available inventory exceeded the scan limit",
      detail: {
        availableWithSecretRef: emailReadiness.availableWithSecretRef,
        runtimeReadinessScanned: emailReadiness.runtimeReadinessScanned,
        runtimeReadinessScanLimit: emailReadiness.runtimeReadinessScanLimit
      }
    });
  }

  if ((runnableRequiringProxy.length > 0 || smokeCandidatesRequiringProxy.length > 0) && activeProxyEndpoints === 0) {
    issues.push({
      code: "proxy_pool_empty_for_mvp2",
      severity: "blocker",
      message: "MVP2 runnable or smoke-candidate sites require proxy, but no placement-enabled endpoint in an active placement-enabled pool exists",
      detail: {
        runnableRequiringProxy: runnableRequiringProxy.map((site) => site.domain).slice(0, 50),
        smokeCandidatesRequiringProxy: smokeCandidatesRequiringProxy.map((site) => site.domain).slice(0, 50)
      }
    });
  }

  if (staleRunningJobs.length > 0) {
    issues.push({
      code: "stale_running_jobs",
      severity: "blocker",
      message: "Some running jobs exceeded timeoutSeconds and need recovery",
      detail: staleRunningJobs.map((job) => ({
        id: job.id,
        projectId: job.projectId,
        siteId: job.siteId,
        attempt: job.attempt,
        maxAttempts: job.maxAttempts,
        timeoutSeconds: job.timeoutSeconds,
        startedAt: job.startedAt
      }))
    });
  }

  if (staleRetryingJobs.length > 0) {
    issues.push({
      code: "stale_retrying_jobs",
      severity: "warning",
      message: "Some retrying jobs have not returned to the queue within the expected retry delay",
      detail: staleRetryingJobs.map((job) => ({
        id: job.id,
        projectId: job.projectId,
        siteId: job.siteId,
        attempt: job.attempt,
        maxAttempts: job.maxAttempts,
        updatedAt: job.updatedAt,
        finalReason: job.finalReason
      }))
    });
  }

  if (errorsMissingArtifacts.length > 0) {
    issues.push({
      code: "missing_error_artifacts",
      severity: "warning",
      message: "Some recent errors are missing screenshot, trace, log path or technical context",
      detail: errorsMissingArtifacts.map((error) => ({
        id: error.id,
        siteId: error.siteId,
        jobId: error.jobId,
        stage: error.stage,
        type: error.type,
        missing: missingErrorArtifactFields(error),
        createdAt: error.createdAt
      }))
    });
  }

  const totalRuns = metrics.reduce((sum, item) => sum + item.totalRuns, 0);
  const successfulRuns = metrics.reduce((sum, item) => sum + item.successfulRuns, 0);

  return {
    target,
    maxSmokeAgeDays,
    counts: {
      totalSites: sites.length,
      automationSites: automationSites.length,
      activeAutomationWithoutPermission: activeAutomationWithoutPermission.length,
      runnableSites: runnableSites.length,
      activeWithoutPassedSmoke: activeWithoutPassedSmoke.length,
      failedSmokeSites: failedSmokeSites.length,
      staleSmokeSites: staleSmokeSites.length,
      failedSmokeCandidateSites: failedSmokeCandidateSites.length,
      missingMetricsSites: missingMetricsSites.length,
      smokeCandidateSites: smokeCandidateSites.length,
      playwrightInventorySites: playwrightInventorySites.length,
      playwrightSitesWithScenarios: playwrightSitesWithScenarios.length,
      automationBlockedPlaywrightSites: automationBlockedPlaywrightSites.length,
      automationAllowedWithoutScenario: automationAllowedWithoutScenario.length,
      staleRunningJobs: staleRunningJobs.length,
      staleRetryingJobs: staleRetryingJobs.length,
      errorsMissingArtifacts: errorsMissingArtifacts.length,
      runnableRequiringEmail: runnableRequiringEmail.length,
      runnableRequiringProxy: runnableRequiringProxy.length,
      smokeCandidatesRequiringEmail: smokeCandidatesRequiringEmail.length,
      smokeCandidatesRequiringProxy: smokeCandidatesRequiringProxy.length,
      availableEmailAccounts: emailReadiness.availableWithSecretRef,
      availableEmailAccountsWithSecretRef: emailReadiness.availableWithSecretRef,
      runtimeReadyAvailableEmailAccounts: emailReadiness.runtimeReadyAvailable,
      emailRuntimeReadinessScanned: emailReadiness.runtimeReadinessScanned,
      emailRuntimeReadinessScanLimit: emailReadiness.runtimeReadinessScanLimit,
      emailRuntimeReadinessScanTruncated: emailReadiness.runtimeReadinessScanTruncated,
      activeProxyEndpoints
    },
    queue: Object.fromEntries(queueCounts.map((entry) => [entry.status, entry._count._all])),
    runtime: {
      totalRuns,
      successfulRuns,
      successRate: totalRuns > 0 ? Math.round((successfulRuns / totalRuns) * 1000) / 10 : null
    },
    firstRunnableDomains: runnableSites.map((site) => site.domain).slice(0, 50),
    firstSmokeCandidateDomains: smokeCandidateSites.map((site) => site.domain).slice(0, 50),
    firstFailedSmokeCandidateDomains: failedSmokeCandidateSites.map((site) => site.domain).slice(0, 50),
    issues
  };
}

function isStaleRetryingJob(job: { updatedAt: Date }, now: Date, thresholdMs: number) {
  return now.getTime() - job.updatedAt.getTime() > Math.max(0, thresholdMs);
}

function hasMissingErrorArtifacts(error: {
  screenshotPath: string | null;
  tracePath: string | null;
  logPath: string | null;
  context: unknown;
}) {
  return missingErrorArtifactFields(error).length > 0;
}

function missingErrorArtifactFields(error: {
  screenshotPath: string | null;
  tracePath: string | null;
  logPath: string | null;
  context: unknown;
}) {
  const missing = [];
  if (!error.screenshotPath) missing.push("screenshotPath");
  if (!error.tracePath) missing.push("tracePath");
  if (!error.logPath) missing.push("logPath");
  if (!error.context || (typeof error.context === "object" && Object.keys(error.context).length === 0)) missing.push("context");
  return missing;
}

function isMvp2Runnable(
  site: {
    status: string;
    automationAllowed: boolean;
    permissionSource: string | null;
    publicLinkClass: string | null;
    disabledUntil: Date | null;
    executorType: string;
    scenarios: Array<{ status: string; lastSmokeStatus: string | null }>;
  } & CoherentPublicLinkEvidenceSite &
    PersistedEvidenceCandidateSite,
  now: Date,
  placementSuccessPolicy: PlacementSuccessPolicy
) {
  const acceptedPublicLinkClass =
    site.publicLinkClass === "strict_dofollow" ||
    (allowsPersistedFallbackPlacement(placementSuccessPolicy) && site.publicLinkClass === null);
  return (
    site.status === "active" &&
    site.automationAllowed &&
    hasExplicitSiteMutationPermission(site) &&
    hasCoherentSitePersistedOrPublicEvidence(site, placementSuccessPolicy) &&
    acceptedPublicLinkClass &&
    (!site.disabledUntil || site.disabledUntil.getTime() <= now.getTime()) &&
    site.executorType === "playwright" &&
    site.scenarios.some((scenario) => scenario.status === "active" && scenario.lastSmokeStatus === "succeeded")
  );
}

function isSmokeCandidateSite(site: {
  status: string;
  automationAllowed: boolean;
  permissionSource: string | null;
  executorType: string;
  scenarios: Array<{ status: string; schema: unknown; lastSmokeStatus: string | null }>;
}) {
  if (!site.automationAllowed || !hasExplicitSiteMutationPermission(site) || site.executorType !== "playwright") return false;
  if (site.status === "active" && hasPassedActiveScenario(site)) return false;
  if (!["candidate", "active", "manual_review"].includes(site.status)) return false;
  const scenario = site.scenarios[0];
  if (!scenario || !["candidate", "active", "manual_review"].includes(scenario.status)) return false;
  return getScenarioSmokeBatchSkipReason(scenario) === null;
}

function isFailedSmokeCandidateSite(site: {
  status: string;
  automationAllowed: boolean;
  permissionSource: string | null;
  executorType: string;
  scenarios: Array<{ status: string; schema: unknown; lastSmokeStatus: string | null }>;
}) {
  if (!site.automationAllowed || !hasExplicitSiteMutationPermission(site) || site.executorType !== "playwright") return false;
  if (site.status === "active" && hasPassedActiveScenario(site)) return false;
  if (!["candidate", "active", "manual_review"].includes(site.status)) return false;
  const scenario = site.scenarios[0];
  if (!scenario || scenario.lastSmokeStatus !== "failed") return false;
  return getScenarioSmokeBatchSkipReason(scenario, { includeFailed: true }) === null;
}

function activeScenarios<T extends { status: string; lastSmokeStatus: string | null }>(site: { scenarios: T[] }) {
  return site.scenarios.filter((scenario) => scenario.status === "active");
}

function hasPassedActiveScenario(site: { scenarios: Array<{ status: string; lastSmokeStatus: string | null }> }) {
  return activeScenarios(site).some((scenario) => scenario.lastSmokeStatus === "succeeded");
}

function siteSmokeSummary(site: {
  domain: string;
  status: string;
  executorType: string;
  automationAllowed: boolean;
  scenarios: Array<{ version: number; status: string; lastSmokeStatus: string | null; lastSmokeAt: Date | null; lastSmokeMessage: string | null }>;
}) {
  return {
    domain: site.domain,
    status: site.status,
    executorType: site.executorType,
    automationAllowed: site.automationAllowed,
    scenarios: activeScenarios(site).map((scenario) => ({
      version: scenario.version,
      status: scenario.status,
      lastSmokeStatus: scenario.lastSmokeStatus,
      lastSmokeAt: scenario.lastSmokeAt,
      lastSmokeMessage: scenario.lastSmokeMessage
    }))
  };
}

function siteLatestScenarioSummary(site: {
  domain: string;
  status: string;
  executorType: string;
  automationAllowed: boolean;
  scenarios: Array<{ version: number; status: string; lastSmokeStatus: string | null; lastSmokeAt: Date | null; lastSmokeMessage: string | null }>;
}) {
  return {
    domain: site.domain,
    status: site.status,
    executorType: site.executorType,
    automationAllowed: site.automationAllowed,
    scenario: site.scenarios[0]
      ? {
          version: site.scenarios[0].version,
          status: site.scenarios[0].status,
          lastSmokeStatus: site.scenarios[0].lastSmokeStatus,
          lastSmokeAt: site.scenarios[0].lastSmokeAt,
          lastSmokeMessage: site.scenarios[0].lastSmokeMessage
        }
      : null
  };
}
