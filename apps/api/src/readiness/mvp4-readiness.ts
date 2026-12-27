import type { PrismaClient } from "@prisma/client";
import { isCoherentPlacedEvidence } from "../sites/placed-site-summary";

export type Mvp4ReadinessIssue = {
  code: string;
  severity: "blocker" | "warning";
  message: string;
  detail?: unknown;
};

export interface Mvp4ReadinessOptions {
  runningTimeoutMinutes?: number;
  now?: Date;
}

export async function getMvp4Readiness(prisma: Pick<PrismaClient, "siteIntakeCandidate">, options: Mvp4ReadinessOptions = {}) {
  const runningTimeoutMinutes = options.runningTimeoutMinutes ?? 30;
  const now = options.now ?? new Date();
  const runningCutoff = new Date(now.getTime() - runningTimeoutMinutes * 60 * 1000);

  const [candidates, counts] = await Promise.all([
    prisma.siteIntakeCandidate.findMany({
      orderBy: { createdAt: "desc" },
      take: 200,
      include: {
        site: {
          select: {
            id: true,
            domain: true,
            status: true,
            placements: {
              where: { status: "succeeded" },
              select: {
                id: true,
                siteId: true,
                projectId: true,
                status: true,
                site: { select: { id: true, status: true } },
                job: { select: { siteId: true, projectId: true, status: true, purpose: true } }
              }
            }
          }
        },
        scenario: { select: { id: true, status: true, lastSmokeStatus: true } }
      }
    }),
    prisma.siteIntakeCandidate.groupBy({
      by: ["status", "testStatus"],
      _count: { _all: true }
    })
  ]);

  const activeWithoutPromotion = candidates.filter((candidate) => candidate.scenario?.status === "active" && candidate.status !== "promoted");
  const promotedWithoutTests = candidates.filter(
    (candidate) => candidate.status === "promoted" && !candidateHasCoherentPlacement(candidate) &&
      (candidate.passedTests < candidate.requestedTests || candidate.failedTests > 0 || candidate.manualReviewTests > 0)
  );
  const missingDrafts = candidates.filter(
    (candidate) =>
      !["invalid", "duplicate"].includes(candidate.status) && !candidateHasCoherentPlacement(candidate) &&
      (!candidate.siteId || !candidate.scenarioId || !candidate.analysis || !candidate.draftSchema)
  );
  const legacyUrlOnlyAnalysis = candidates.filter(
    (candidate) =>
      !["invalid", "duplicate"].includes(candidate.status) &&
      candidate.analysis &&
      !hasModernIntakeAnalysis(candidate.analysis)
  );
  const staleRunning = candidates.filter(
    (candidate) => ["queued", "running"].includes(candidate.testStatus) && candidate.updatedAt.getTime() < runningCutoff.getTime()
  );
  const needsManualReview = candidates.filter((candidate) => candidate.status === "manual_review" || candidate.testStatus === "manual_review");

  const issues: Mvp4ReadinessIssue[] = [];
  if (activeWithoutPromotion.length > 0) {
    issues.push({
      code: "mvp4_active_without_candidate_promotion",
      severity: "blocker",
      message: "Some intake candidates reached active without MVP4 operator promotion",
      detail: activeWithoutPromotion.map(candidateSummary)
    });
  }

  if (promotedWithoutTests.length > 0) {
    issues.push({
      code: "mvp4_promoted_without_required_tests",
      severity: "blocker",
      message: "Promoted candidates must pass all requested tests and have no failed/manual-review tests",
      detail: promotedWithoutTests.map(candidateSummary)
    });
  }

  if (missingDrafts.length > 0) {
    issues.push({
      code: "mvp4_candidate_missing_analysis_or_draft",
      severity: "blocker",
      message: "Candidate/manual-review sites must have analysis, draft schema, site and scenario references",
      detail: missingDrafts.map(candidateSummary)
    });
  }

  if (staleRunning.length > 0) {
    issues.push({
      code: "mvp4_stale_candidate_tests",
      severity: "blocker",
      message: `Some candidate tests stayed queued/running for more than ${runningTimeoutMinutes} minutes`,
      detail: staleRunning.map(candidateSummary)
    });
  }

  if (legacyUrlOnlyAnalysis.length > 0) {
    issues.push({
      code: "mvp4_legacy_url_only_analysis",
      severity: "warning",
      message: "Some candidates were created before MVP4 HTML intake analysis and should be re-analyzed before promotion",
      detail: legacyUrlOnlyAnalysis.map(candidateSummary)
    });
  }

  if (needsManualReview.length > 0) {
    issues.push({
      code: "mvp4_candidates_need_manual_review",
      severity: "warning",
      message: "Some candidates require operator review before they can become active",
      detail: needsManualReview.map(candidateSummary)
    });
  }

  return {
    runningTimeoutMinutes,
    counts: {
      candidates: candidates.length,
      activeWithoutPromotion: activeWithoutPromotion.length,
      promotedWithoutTests: promotedWithoutTests.length,
      missingDrafts: missingDrafts.length,
      legacyUrlOnlyAnalysis: legacyUrlOnlyAnalysis.length,
      staleRunning: staleRunning.length,
      needsManualReview: needsManualReview.length
    },
    candidates: Object.fromEntries(counts.map((entry) => [`${entry.status}:${entry.testStatus}`, entry._count._all])),
    issues
  };
}

function candidateHasCoherentPlacement(candidate: {
  site: null | { placements: Array<Parameters<typeof isCoherentPlacedEvidence>[0]> };
}) {
  return candidate.site?.placements.some(isCoherentPlacedEvidence) ?? false;
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return Boolean(input) && typeof input === "object" && !Array.isArray(input);
}

function hasModernIntakeAnalysis(input: unknown): boolean {
  if (!isRecord(input)) return false;
  const version = Number(input.version);
  return Number.isInteger(version) && version >= 2 && ["html_fetch", "url_fallback"].includes(String(input.source));
}

function candidateSummary(candidate: {
  id: string;
  domain: string;
  status: string;
  testStatus: string;
  requestedTests: number;
  passedTests: number;
  failedTests: number;
  manualReviewTests: number;
  queuedTests: number;
  site?: { id: string; domain: string; status: string } | null;
  scenario?: { id: string; status: string; lastSmokeStatus: string | null } | null;
}) {
  return {
    id: candidate.id,
    domain: candidate.domain,
    status: candidate.status,
    testStatus: candidate.testStatus,
    tests: {
      requested: candidate.requestedTests,
      queued: candidate.queuedTests,
      passed: candidate.passedTests,
      failed: candidate.failedTests,
      manualReview: candidate.manualReviewTests
    },
    site: candidate.site,
    scenario: candidate.scenario
  };
}
