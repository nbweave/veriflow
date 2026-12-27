import type { PrismaService } from "../prisma/prisma.service";
import { isSearchResultPlacementUrl } from "./learning-placement-validation";

const FALSE_POSITIVE_REASON = "False positive: search result URL is not a durable public placement";

export async function reconcileInvalidVerifiedLearningAttempts(prisma: PrismaService, now = new Date()) {
  const attempts = await prisma.learningAttempt.findMany({
    where: { status: "verified", placedUrl: { not: null } },
    include: { candidate: true, pattern: true },
    orderBy: { verifiedAt: "asc" },
    take: 100
  });
  const invalid = attempts.filter((attempt) => isSearchResultPlacementUrl(attempt.placedUrl ?? ""));

  for (const attempt of invalid) {
    await prisma.$transaction(async (tx) => {
      await tx.learningAttempt.update({
        where: { id: attempt.id },
        data: {
          status: "failed",
          diagnosticClass: "search_result_not_placement",
          reason: FALSE_POSITIVE_REASON,
          verifiedAt: null
        }
      });

      if (attempt.pattern) {
        await tx.scenarioPattern.update({
          where: { id: attempt.pattern.id },
          data: reconcilePatternAfterFalsePositive(attempt.pattern, attempt.domain)
        });
      }

      await tx.siteIntakeCandidate.update({
        where: { id: attempt.candidateId },
        data: { status: "manual_review", testStatus: "manual_review", reason: FALSE_POSITIVE_REASON }
      });

      if (attempt.candidate.scenarioId) {
        await tx.siteScenario.update({
          where: { id: attempt.candidate.scenarioId },
          data: {
            status: "manual_review",
            lastSmokeStatus: "failed",
            lastSmokeAt: now,
            lastSmokeMessage: FALSE_POSITIVE_REASON
          }
        });
      }

      if (attempt.candidate.siteId) {
        const otherPassedScenarios = await tx.siteScenario.count({
          where: {
            siteId: attempt.candidate.siteId,
            id: attempt.candidate.scenarioId ? { not: attempt.candidate.scenarioId } : undefined,
            status: "active",
            lastSmokeStatus: "succeeded"
          }
        });
        if (otherPassedScenarios === 0) {
          await tx.site.update({
            where: { id: attempt.candidate.siteId },
            data: { status: "manual_review", automationAllowed: false }
          });
        }
      }
    });
  }

  return { reconciled: invalid.length, domains: invalid.map((attempt) => attempt.domain) };
}

export function reconcilePatternAfterFalsePositive(
  pattern: {
    status: string;
    successCount: number;
    failureCount: number;
    consecutiveFailureCount: number;
    successfulDomains: string[];
    failedDomains: string[];
  },
  domain: string
) {
  const successfulDomains = pattern.successfulDomains.filter((candidate) => candidate !== domain);
  const failedDomains = [...new Set([...pattern.failedDomains, domain])];
  return {
    successfulDomains,
    failedDomains,
    successCount: successfulDomains.length,
    failureCount: { increment: 1 },
    consecutiveFailureCount: pattern.consecutiveFailureCount + 1,
    lastErrorClass: "search_result_not_placement",
    status: pattern.status === "disabled" ? "disabled" : successfulDomains.length >= 3 ? "active" : "learning"
  };
}
