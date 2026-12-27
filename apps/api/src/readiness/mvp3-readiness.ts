import type { PrismaClient } from "@prisma/client";

export type Mvp3ReadinessIssue = {
  code: string;
  severity: "blocker" | "warning";
  message: string;
  detail?: unknown;
};

export interface Mvp3ReadinessOptions {
  maxCheckAgeHours?: number;
  runningTimeoutMinutes?: number;
  recentErrorLimit?: number;
  schedulerEnabled?: boolean;
  diagnosticsProvider?: string;
  openAiConfigured?: boolean;
  now?: Date;
}

export async function getMvp3Readiness(
  prisma: Pick<PrismaClient, "site" | "siteCheckRun" | "errorRecord">,
  options: Mvp3ReadinessOptions = {}
) {
  const maxCheckAgeHours = options.maxCheckAgeHours ?? 24;
  const runningTimeoutMinutes = options.runningTimeoutMinutes ?? 30;
  const recentErrorLimit = options.recentErrorLimit ?? 50;
  const schedulerEnabled = options.schedulerEnabled ?? true;
  const diagnosticsProvider = options.diagnosticsProvider ?? "auto";
  const openAiConfigured = options.openAiConfigured ?? false;
  const now = options.now ?? new Date();
  const checkCutoff = new Date(now.getTime() - maxCheckAgeHours * 60 * 60 * 1000);
  const runningCutoff = new Date(now.getTime() - runningTimeoutMinutes * 60 * 1000);

  const [runnableSites, recentChecks, staleRunningChecks, recentErrors, checkCounts] = await Promise.all([
    prisma.site.findMany({
      where: {
        status: "active",
        automationAllowed: true,
        executorType: "playwright",
        OR: [{ disabledUntil: null }, { disabledUntil: { lte: now } }]
      },
      select: {
        id: true,
        domain: true,
        lastCheckedAt: true,
        checkRuns: {
          orderBy: { createdAt: "desc" },
          take: 1,
          select: { id: true, status: true, createdAt: true, diagnosticClass: true, repairRecommendation: true }
        }
      }
    }),
    prisma.siteCheckRun.findMany({
      where: { createdAt: { gte: checkCutoff } },
      select: { id: true, siteId: true, status: true, trigger: true, diagnosticClass: true, repairRecommendation: true, createdAt: true }
    }),
    prisma.siteCheckRun.findMany({
      where: {
        status: { in: ["queued", "running", "retrying"] },
        updatedAt: { lt: runningCutoff }
      },
      select: { id: true, siteId: true, status: true, trigger: true, updatedAt: true, jobId: true }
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
        diagnosticClass: true,
        repairRecommendation: true,
        diagnosticsSource: true,
        createdAt: true
      }
    }),
    prisma.siteCheckRun.groupBy({
      by: ["status"],
      _count: { _all: true }
    })
  ]);

  const issues: Mvp3ReadinessIssue[] = [];
  const uncheckedSites = runnableSites.filter((site) => !site.lastCheckedAt || site.lastCheckedAt.getTime() < checkCutoff.getTime());
  const errorsWithoutDiagnostics = recentErrors.filter((error) => !error.diagnosticClass || !error.repairRecommendation || !error.diagnosticsSource);
  const failedChecksWithoutRecommendation = recentChecks.filter(
    (check) => ["failed", "manual_review"].includes(check.status) && (!check.diagnosticClass || !check.repairRecommendation)
  );

  if (!schedulerEnabled) {
    issues.push({
      code: "mvp3_scheduler_disabled",
      severity: "blocker",
      message: "Autonomous site check scheduler is disabled"
    });
  }

  if (diagnosticsProvider === "rule_based") {
    issues.push({
      code: "mvp3_ai_classifier_disabled",
      severity: "warning",
      message: "MVP3 diagnostics are explicitly configured as rule_based instead of AI/OpenAI"
    });
  } else if (!openAiConfigured) {
    issues.push({
      code: "mvp3_openai_classifier_not_configured",
      severity: "warning",
      message: "OPENAI_API_KEY is missing; diagnostics will use rule-based fallback until OpenAI is configured"
    });
  }

  if (runnableSites.length > 0 && recentChecks.length === 0) {
    issues.push({
      code: "mvp3_no_recent_checks",
      severity: "blocker",
      message: `No site checks were created during the last ${maxCheckAgeHours} hours`,
      detail: { runnableSites: runnableSites.length }
    });
  }

  if (uncheckedSites.length > 0) {
    issues.push({
      code: "mvp3_stale_site_checks",
      severity: "warning",
      message: `Some runnable sites were not checked during the last ${maxCheckAgeHours} hours`,
      detail: uncheckedSites.map((site) => ({ id: site.id, domain: site.domain, lastCheckedAt: site.lastCheckedAt })).slice(0, 50)
    });
  }

  if (staleRunningChecks.length > 0) {
    issues.push({
      code: "mvp3_stale_check_runs",
      severity: "blocker",
      message: `Some site checks stayed queued/running/retrying for more than ${runningTimeoutMinutes} minutes`,
      detail: staleRunningChecks
    });
  }

  if (errorsWithoutDiagnostics.length > 0) {
    issues.push({
      code: "mvp3_errors_without_diagnostics",
      severity: "blocker",
      message: "Recent errors are missing diagnostic class or repair recommendation",
      detail: errorsWithoutDiagnostics.slice(0, 50)
    });
  }

  if (failedChecksWithoutRecommendation.length > 0) {
    issues.push({
      code: "mvp3_failed_checks_without_recommendation",
      severity: "blocker",
      message: "Failed/manual-review checks must include a diagnostic class and operator recommendation",
      detail: failedChecksWithoutRecommendation.slice(0, 50)
    });
  }

  return {
    maxCheckAgeHours,
    runningTimeoutMinutes,
    counts: {
      runnableSites: runnableSites.length,
      recentChecks: recentChecks.length,
      uncheckedSites: uncheckedSites.length,
      staleRunningChecks: staleRunningChecks.length,
      recentErrors: recentErrors.length,
      errorsWithoutDiagnostics: errorsWithoutDiagnostics.length,
      failedChecksWithoutRecommendation: failedChecksWithoutRecommendation.length
    },
    scheduler: {
      enabled: schedulerEnabled
    },
    diagnostics: {
      provider: diagnosticsProvider,
      openAiConfigured
    },
    checkRuns: Object.fromEntries(checkCounts.map((entry) => [entry.status, entry._count._all])),
    issues
  };
}
