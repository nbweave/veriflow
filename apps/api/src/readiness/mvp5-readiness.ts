import type { PrismaClient } from "@prisma/client";
import { normalizeDomain } from "@veriflow/shared";
import { getScenarioSmokeBatchSkipReason } from "../sites/scenario-smoke-batch";
import { getCandidateQueueReadinessReasons, hasCandidateQueueSlot } from "../sites/site-candidate-queue-readiness";
import {
  buildDeterministicLearningAdmission,
  getDeterministicLearningAdmissionReasons,
  type DeterministicLearningAdmission
} from "../sites/deterministic-learning-admission";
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
import {
  activeCmsPermissionWhere,
  CMS_CAPABILITY_PROBE_TTL_MS,
  cmsCredentialRuntimeFailure,
  cmsPermissionEvidenceFailure
} from "../sites/cms-permission-gate";
import { isInternalHarnessSite } from "../sites/internal-sites";

const PRODUCTION_EXECUTOR_TYPES = new Set(["playwright", "cms_api"]);

export type Mvp5ReadinessIssue = {
  code: string;
  severity: "blocker" | "warning";
  message: string;
  detail?: unknown;
};

export interface Mvp5ScalingPolicy {
  targetProjects: number;
  targetLinksPerProject: number;
  targetWorkerConcurrency: number;
  workerConcurrency: number;
  maxWaitingJobs: number;
  maxActiveJobs: number;
  projectBatchMaxProjects: number;
  projectBatchWaveSize: number;
}

export interface Mvp5ReadinessOptions {
  targetProjects?: number;
  targetLinksPerProject?: number;
  targetDurationHours?: number;
  scalingPolicy?: Mvp5ScalingPolicy;
  now?: Date;
  observedAveragePlacementDurationMs?: number;
}

export async function getMvp5Readiness(
  prisma: Pick<PrismaClient, "site" | "siteIntakeCandidate">,
  options: Mvp5ReadinessOptions = {}
) {
  const placementSuccessPolicy = readPlacementSuccessPolicy();
  const policy = options.scalingPolicy;
  const targetProjects = options.targetProjects ?? policy?.targetProjects ?? 20;
  const targetLinksPerProject = options.targetLinksPerProject ?? policy?.targetLinksPerProject ?? 500;
  const targetDurationHours = options.targetDurationHours ?? 3;
  const now = options.now ?? new Date();
  const totalTargetPlacements = targetProjects * targetLinksPerProject;
  const issues: Mvp5ReadinessIssue[] = [];

  const [sites, intakeStatusCounts, intakeCandidates, allIntakeCandidateKeys] = await Promise.all([
    prisma.site.findMany({
      include: {
        publicLinkSourceJob: { include: { placement: true } },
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
        },
        metrics: {
          select: { totalRuns: true, averageDurationMs: true }
        },
        scenarios: {
          orderBy: [{ version: "desc" }, { updatedAt: "desc" }],
          include: {
            intakeCandidates: {
              orderBy: { createdAt: "desc" },
              take: 1,
              select: { analysis: true }
            }
          }
        },
        permissionEvidence: {
          where: activeCmsPermissionWhere(now),
          orderBy: { createdAt: "desc" },
          take: 1
        },
        publishingCredentials: {
          where: {
            status: "active",
            lastProbeStatus: "verified",
            lastProbedAt: { gte: new Date(now.getTime() - CMS_CAPABILITY_PROBE_TTL_MS) }
          },
          orderBy: { version: "desc" },
          take: 1
        }
      },
      orderBy: [{ priority: "desc" }, { domain: "asc" }]
    }),
    prisma.siteIntakeCandidate.groupBy({
      by: ["status"],
      _count: { _all: true }
    }),
    prisma.siteIntakeCandidate.findMany({
      where: {
        status: { in: ["added", "failed", "manual_review"] },
        testStatus: { in: ["not_started", "failed", "manual_review"] }
      },
      include: {
        batch: true,
        site: true,
        scenario: true
      },
      orderBy: [{ createdAt: "asc" }, { domain: "asc" }]
    }),
    prisma.siteIntakeCandidate.findMany({
      select: { id: true, siteId: true, domain: true, status: true }
    })
  ]);

  const activeAutomationWithoutPermission = sites.filter(
    (site) => site.status === "active" && site.automationAllowed && !hasExplicitSiteMutationPermission(site)
  );
  const activeAutomationSites = sites.filter(
    (site) => site.status === "active" && site.automationAllowed && hasExplicitSiteMutationPermission(site)
  );
  const runnableSites = activeAutomationSites.filter((site) => isRunnableSite(site, now, placementSuccessPolicy));
  const verifiedPublicPlacementSites = dedupeSitesByDomain(
    sites.filter((site) => isVerifiedPublicPlacementSite(site, now, placementSuccessPolicy))
  );
  const harnessRunnableSites = verifiedPublicPlacementSites.filter(isHarnessSite);
  const realExternalVerifiedPublicPlacementSites = verifiedPublicPlacementSites.filter((site) => !isHarnessSite(site));
  const realExternalRunnableSites = runnableSites.filter((site) => !isHarnessSite(site));
  const realExternalPlacementOnlySites = realExternalVerifiedPublicPlacementSites.filter(
    (site) => site.publicLinkClass === "public_nofollow" || site.publicLinkClass === "non_indexable"
  );
  // Compatibility alias. The authoritative 500-site KPI is now the unique,
  // externally verified public-placement pool, irrespective of link class.
  const realExternalUsableSites = realExternalVerifiedPublicPlacementSites;
  const realExternalAnchorRunnableSites = realExternalVerifiedPublicPlacementSites.filter((site) => site.supportsAnchor);
  const smokeCandidateSites = sites.filter(isSmokeCandidateSite);
  const realExternalSmokeCandidateSites = smokeCandidateSites.filter((site) => !isHarnessSite(site));
  const candidateQueueInput = {
    requestedTests: 1,
    routes: new Set(["test_ready"] as const),
    captchaAllowlistDomains: new Set<string>()
  };
  const deterministicAdmission = buildDeterministicLearningAdmission(intakeCandidates);
  const canonicalIntakeCandidates = selectCanonicalCandidates(intakeCandidates);
  const candidateEvaluations = canonicalIntakeCandidates.map((candidate) => ({
    candidate,
    reasons: getAutoQueueEligibilityReasons(candidate, candidateQueueInput, now, deterministicAdmission)
  }));
  const analysisGateReadyCandidates = candidateEvaluations.filter(({ candidate }) => getCandidateQueueReadinessReasons(candidate, candidateQueueInput).length === 0);
  const autoQueueEligibleCandidates = dedupeCandidateSites(candidateEvaluations.filter(({ reasons }) => reasons.length === 0).map(({ candidate }) => candidate));
  const realExternalAutoQueueEligibleCandidates = autoQueueEligibleCandidates.filter((candidate) => candidate.site && !isHarnessSite(candidate.site));
  const autoQueueBlockers = summarizeCandidateBlockers(candidateEvaluations.flatMap(({ reasons }) => reasons));

  if (realExternalUsableSites.length < targetLinksPerProject) {
    issues.push({
      code: "production_external_pool_too_small",
      severity: "blocker",
      message: `Verified public placement pool is below per-project target ${targetLinksPerProject}`,
      detail: {
        realExternalUsableSites: realExternalUsableSites.length,
        verifiedPublicPlacementSites: realExternalVerifiedPublicPlacementSites.length,
        realExternalRunnableSites: realExternalRunnableSites.length,
        realExternalPlacementOnlySites: realExternalPlacementOnlySites.length,
        targetLinksPerProject,
        deficit: targetLinksPerProject - realExternalUsableSites.length,
        harnessRunnableSites: harnessRunnableSites.length
      }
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

  if (realExternalAnchorRunnableSites.length < targetLinksPerProject) {
    issues.push({
      code: "production_anchor_pool_too_small",
      severity: "warning",
      message: `Anchor-capable subset is below per-project target ${targetLinksPerProject}; plain URL placements remain usable`,
      detail: {
        realExternalAnchorRunnableSites: realExternalAnchorRunnableSites.length,
        targetLinksPerProject,
        deficit: targetLinksPerProject - realExternalAnchorRunnableSites.length
      }
    });
  }

  if (policy) {
    if (policy.targetProjects !== targetProjects || policy.targetLinksPerProject !== targetLinksPerProject) {
      issues.push({
        code: "scaling_policy_target_mismatch",
        severity: "warning",
        message: "Scaling policy target differs from MVP5 readiness target",
        detail: {
          readiness: { targetProjects, targetLinksPerProject },
          policy: { targetProjects: policy.targetProjects, targetLinksPerProject: policy.targetLinksPerProject }
        }
      });
    }

    if (policy.workerConcurrency < policy.targetWorkerConcurrency) {
      issues.push({
        code: "worker_concurrency_below_target",
        severity: "blocker",
        message: `Worker concurrency is below target ${policy.targetWorkerConcurrency}`,
        detail: { workerConcurrency: policy.workerConcurrency, targetWorkerConcurrency: policy.targetWorkerConcurrency }
      });
    }

    if (policy.maxWaitingJobs < totalTargetPlacements) {
      issues.push({
        code: "queue_waiting_capacity_below_target",
        severity: "blocker",
        message: `Queue waiting capacity is below target backlog ${totalTargetPlacements}`,
        detail: { maxWaitingJobs: policy.maxWaitingJobs, totalTargetPlacements }
      });
    }

    if (policy.maxActiveJobs < policy.targetWorkerConcurrency) {
      issues.push({
        code: "queue_active_capacity_below_worker_target",
        severity: "blocker",
        message: `Queue active capacity is below worker target ${policy.targetWorkerConcurrency}`,
        detail: { maxActiveJobs: policy.maxActiveJobs, targetWorkerConcurrency: policy.targetWorkerConcurrency }
      });
    }

    if (policy.projectBatchMaxProjects < targetProjects) {
      issues.push({
        code: "project_batch_capacity_below_target",
        severity: "blocker",
        message: `Project batch capacity is below target ${targetProjects}`,
        detail: { projectBatchMaxProjects: policy.projectBatchMaxProjects, targetProjects }
      });
    }

    if (policy.projectBatchWaveSize < policy.targetWorkerConcurrency) {
      issues.push({
        code: "project_batch_wave_below_worker_target",
        severity: "warning",
        message: `Project batch wave size is below worker target ${policy.targetWorkerConcurrency}`,
        detail: { projectBatchWaveSize: policy.projectBatchWaveSize, targetWorkerConcurrency: policy.targetWorkerConcurrency }
      });
    }
  }

  if (realExternalAutoQueueEligibleCandidates.length === 0 && realExternalUsableSites.length < targetLinksPerProject) {
    issues.push({
      code: "no_real_external_auto_queue_candidates",
      severity: "warning",
      message: "No real external candidates are currently eligible for automatic smoke queueing before network preflight",
      detail: {
        realExternalUsableSites: realExternalUsableSites.length,
        targetLinksPerProject,
        autoQueueBlockers
      }
    });
  }

  if (harnessRunnableSites.length > 0) {
    issues.push({
      code: "harness_pool_excluded_from_production",
      severity: "warning",
      message: "Harness sites prove orchestration capacity but are excluded from production SEO pool counts",
      detail: { harnessRunnableSites: harnessRunnableSites.length }
    });
  }

  const requiredPlacementsPerHour = totalTargetPlacements / targetDurationHours;
  const observedAveragePlacementDurationMs =
    options.observedAveragePlacementDurationMs ?? weightedAverageDurationMs(realExternalUsableSites.map((site) => site.metrics));
  const requiredWorkerConcurrencyFromObservedDuration = observedAveragePlacementDurationMs
    ? Math.ceil((requiredPlacementsPerHour / 60) * (observedAveragePlacementDurationMs / 60_000))
    : null;

  if (policy && requiredWorkerConcurrencyFromObservedDuration && policy.workerConcurrency < requiredWorkerConcurrencyFromObservedDuration) {
    issues.push({
      code: "worker_concurrency_below_observed_sla_requirement",
      severity: "blocker",
      message: `Worker concurrency is below the observed SLA requirement ${requiredWorkerConcurrencyFromObservedDuration}`,
      detail: {
        workerConcurrency: policy.workerConcurrency,
        requiredWorkerConcurrencyFromObservedDuration,
        observedAveragePlacementDurationMs
      }
    });
  }

  return {
    productionReady: !issues.some((issue) => issue.severity === "blocker"),
    target: {
      targetProjects,
      targetLinksPerProject,
      totalTargetPlacements,
      targetDurationHours,
      requiredPlacementsPerHour: round(requiredPlacementsPerHour),
      requiredPlacementsPerMinute: round(requiredPlacementsPerHour / 60)
    },
    counts: {
      totalSites: sites.length,
      activeAutomationSites: activeAutomationSites.length,
      activeAutomationWithoutPermission: activeAutomationWithoutPermission.length,
      runnableSites: runnableSites.length,
      realExternalRunnableSites: realExternalRunnableSites.length,
      realExternalPlacementOnlySites: realExternalPlacementOnlySites.length,
      realExternalUsableSites: realExternalUsableSites.length,
      verifiedPublicPlacementSites: realExternalVerifiedPublicPlacementSites.length,
      verifiedPublicDofollowSites: realExternalVerifiedPublicPlacementSites.filter((site) => site.publicLinkClass === "strict_dofollow").length,
      publicNofollowSites: realExternalVerifiedPublicPlacementSites.filter((site) => site.publicLinkClass === "public_nofollow").length,
      nonIndexableSites: realExternalVerifiedPublicPlacementSites.filter((site) => site.publicLinkClass === "non_indexable").length,
      realExternalAnchorRunnableSites: realExternalAnchorRunnableSites.length,
      harnessRunnableSites: harnessRunnableSites.length,
      smokeCandidateSites: smokeCandidateSites.length,
      realExternalSmokeCandidateSites: realExternalSmokeCandidateSites.length,
      analysisGateReadyCandidates: analysisGateReadyCandidates.length,
      autoQueueEligibleSites: autoQueueEligibleCandidates.length,
      realExternalAutoQueueEligibleSites: realExternalAutoQueueEligibleCandidates.length
    },
    intake: Object.fromEntries(intakeStatusCounts.map((entry) => [entry.status, entry._count._all])),
    candidateFunnel: {
      importedCandidates: uniqueCandidateSiteCount(allIntakeCandidateKeys),
      importedCandidateRows: allIntakeCandidateKeys.length,
      duplicateCandidateRows: Math.max(0, allIntakeCandidateKeys.length - uniqueCandidateSiteCount(allIntakeCandidateKeys)),
      scenarioSmokeEligibleSites: smokeCandidateSites.length,
      analysisGateReadyCandidates: analysisGateReadyCandidates.length,
      autoQueueEligibleSites: autoQueueEligibleCandidates.length,
      realExternalAutoQueueEligibleSites: realExternalAutoQueueEligibleCandidates.length,
      autoQueueBlockers
    },
    capacity: {
      observedAveragePlacementDurationMs,
      requiredWorkerConcurrencyFromObservedDuration,
      configuredWorkerConcurrency: policy?.workerConcurrency ?? null,
      concurrencyDeficit:
        policy && requiredWorkerConcurrencyFromObservedDuration ? Math.max(0, requiredWorkerConcurrencyFromObservedDuration - policy.workerConcurrency) : null
    },
    firstRealExternalRunnableDomains: realExternalRunnableSites.map((site) => site.domain).slice(0, 50),
    firstRealExternalPlacementOnlyDomains: realExternalPlacementOnlySites.map((site) => site.domain).slice(0, 50),
    firstRealExternalUsableDomains: realExternalUsableSites.map((site) => site.domain).slice(0, 50),
    firstHarnessRunnableDomains: harnessRunnableSites.map((site) => site.domain).slice(0, 20),
    firstRealExternalSmokeCandidateDomains: realExternalSmokeCandidateSites.map((site) => site.domain).slice(0, 50),
    firstRealExternalAutoQueueEligibleDomains: realExternalAutoQueueEligibleCandidates.map((candidate) => candidate.domain).slice(0, 50),
    policy,
    issues
  };
}

export async function getRealExternalUsableSiteCount(
  prisma: Pick<PrismaClient, "site">,
  now = new Date()
) {
  const placementSuccessPolicy = readPlacementSuccessPolicy();
  const sites = await prisma.site.findMany({
    include: {
      publicLinkSourceJob: { include: { placement: true } },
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
      },
      scenarios: { orderBy: [{ version: "desc" }, { updatedAt: "desc" }] },
      permissionEvidence: {
        where: activeCmsPermissionWhere(now),
        orderBy: { createdAt: "desc" },
        take: 1
      },
      publishingCredentials: {
        where: {
          status: "active",
          lastProbeStatus: "verified",
          lastProbedAt: { gte: new Date(now.getTime() - CMS_CAPABILITY_PROBE_TTL_MS) }
        },
        orderBy: { version: "desc" },
        take: 1
      }
    }
  });
  return dedupeSitesByDomain(
    sites.filter((site) => !isHarnessSite(site) && isVerifiedPublicPlacementSite(site, now, placementSuccessPolicy))
  ).length;
}

interface AutoQueueCandidate {
  id: string;
  siteId: string | null;
  domain: string;
  status: string;
  testStatus: string;
  analysis: unknown | null;
  draftSchema: unknown | null;
  reason: string | null;
  requestedTests: number;
  queuedTests: number;
  passedTests: number;
  failedTests: number;
  manualReviewTests: number;
  updatedAt?: Date;
  batch: { targetUrl: string };
  site: {
    id: string;
    domain: string;
    status: string;
    executorType: string;
    disabledUntil: Date | null;
    permissionSource: string | null;
    notes: string | null;
    requiresCaptcha: boolean;
  } | null;
  scenario: { schema: unknown } | null;
}

function getAutoQueueEligibilityReasons(
  candidate: AutoQueueCandidate,
  input: {
    requestedTests: number;
    routes: ReadonlySet<"test_ready">;
    captchaAllowlistDomains: ReadonlySet<string>;
  },
  now: Date,
  deterministicAdmission: DeterministicLearningAdmission
) {
  const reasons: string[] = [];
  if (!candidate.site) reasons.push("candidate_missing_site");
  if (!candidate.scenario) reasons.push("candidate_missing_scenario");
  if (candidate.site && !hasExplicitSiteMutationPermission(candidate.site)) reasons.push("site_permission_not_recorded");
  if (candidate.site?.status === "active") reasons.push("active_domain_already_runnable");
  if (candidate.site && candidate.site.executorType !== "playwright") reasons.push(`unsupported_executor:${candidate.site.executorType}`);
  if (candidate.site?.disabledUntil && candidate.site.disabledUntil.getTime() > now.getTime()) reasons.push("future_cooldown");

  reasons.push(...getDeterministicLearningAdmissionReasons(candidate, deterministicAdmission));
  if (!hasCandidateQueueSlot(candidate, input)) reasons.push("candidate_test_budget_exhausted_or_target_invalid");
  reasons.push(...getCandidateQueueReadinessReasons(candidate, input));
  return [...new Set(reasons)];
}

function dedupeCandidateSites<T extends Pick<AutoQueueCandidate, "siteId" | "domain">>(candidates: T[]) {
  const seen = new Set<string>();
  return candidates.filter((candidate) => {
    const key = candidate.siteId ?? normalizeDomain(candidate.domain);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function selectCanonicalCandidates<T extends AutoQueueCandidate>(candidates: T[]): T[] {
  const selected = new Map<string, T>();
  for (const candidate of candidates) {
    const key = candidate.siteId ?? normalizeDomain(candidate.domain);
    const existing = selected.get(key);
    if (!existing || canonicalCandidateScore(candidate) >= canonicalCandidateScore(existing)) selected.set(key, candidate);
  }
  return [...selected.values()];
}

function canonicalCandidateScore(candidate: AutoQueueCandidate) {
  let score = candidate.updatedAt?.getTime() ?? 0;
  if (candidate.site && candidate.scenario) score += 1_000;
  if (candidate.status === "added") score += 400;
  if (candidate.testStatus === "not_started") score += 300;
  if (candidate.queuedTests === 0) score += 100;
  if (candidate.passedTests > 0) score += 50;
  score -= candidate.failedTests * 10 + candidate.manualReviewTests * 10;
  return score;
}

function uniqueCandidateSiteCount(candidates: Array<{ siteId: string | null; domain: string }>) {
  return new Set(candidates.map((candidate) => candidate.siteId ?? normalizeDomain(candidate.domain))).size;
}

function summarizeCandidateBlockers(reasons: string[]) {
  const counts = new Map<string, number>();
  for (const reason of reasons) counts.set(reason, (counts.get(reason) ?? 0) + 1);
  return Object.fromEntries([...counts.entries()].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0])));
}

function weightedAverageDurationMs(metrics: Array<{ totalRuns: number; averageDurationMs: number | null } | null>) {
  const durationWeight = metrics.reduce((sum, metric) => sum + (metric?.averageDurationMs ?? 0) * (metric?.totalRuns ?? 0), 0);
  const durationRuns = metrics.reduce((sum, metric) => sum + (metric?.averageDurationMs === null || metric?.averageDurationMs === undefined ? 0 : metric.totalRuns), 0);
  return durationRuns > 0 ? Math.round(durationWeight / durationRuns) : null;
}

function isRunnableSite(
  site: {
    status: string;
    automationAllowed: boolean;
    permissionSource: string | null;
    publicLinkClass: string | null;
    disabledUntil: Date | null;
    executorType: string;
    scenarios: Array<{ status: string; lastSmokeStatus: string | null }>;
    permissionEvidence?: Array<{
      id: string;
      siteId: string;
      scope: string[];
      revokedAt: Date | null;
      validUntil: Date | null;
    }>;
    publishingCredentials?: Array<{
      id: string;
      siteId: string;
      cmsFamily: string;
      authMethod: string;
      status: string;
      lastProbeStatus: string | null;
      lastProbedAt: Date | null;
    }>;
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
    PRODUCTION_EXECUTOR_TYPES.has(site.executorType) &&
    hasRunnableCmsBinding(site, now) &&
    site.scenarios.some((scenario) => scenario.status === "active" && scenario.lastSmokeStatus === "succeeded")
  );
}

function isPlacementOnlyRunnableSite(
  site: {
    status: string;
    automationAllowed: boolean;
    permissionSource: string | null;
    publicLinkClass: string | null;
    disabledUntil: Date | null;
    executorType: string;
    scenarios: Array<{ status: string; lastSmokeStatus: string | null }>;
    permissionEvidence?: Array<{
      id: string;
      siteId: string;
      scope: string[];
      revokedAt: Date | null;
      validUntil: Date | null;
    }>;
    publishingCredentials?: Array<{
      id: string;
      siteId: string;
      cmsFamily: string;
      authMethod: string;
      status: string;
      lastProbeStatus: string | null;
      lastProbedAt: Date | null;
    }>;
  } & CoherentPublicLinkEvidenceSite,
  now: Date
) {
  return (
    site.status === "placement_only" &&
    site.automationAllowed &&
    hasExplicitSiteMutationPermission(site) &&
    hasCoherentSitePublicLinkEvidence(site) &&
    ["public_nofollow", "non_indexable"].includes(site.publicLinkClass ?? "") &&
    (!site.disabledUntil || site.disabledUntil.getTime() <= now.getTime()) &&
    PRODUCTION_EXECUTOR_TYPES.has(site.executorType) &&
    hasRunnableCmsBinding(site, now) &&
    site.scenarios.some((scenario) => scenario.status === "active" && scenario.lastSmokeStatus === "succeeded")
  );
}

/**
 * Authoritative KPI for the 500-site goal. A site counts once per normalized
 * external domain after an active Playwright scenario has a successful smoke
 * and an exact successful Placement — either publicly verified (dofollow,
 * nofollow and non-indexable all count equally) or, when
 * PLACEMENT_SUCCESS_POLICY allows a persisted fallback, durably saved without
 * public verification (e.g. login-only content). The placement itself is the
 * success signal; public visibility is a separate, stronger quality signal
 * tracked in reports, not a requirement for this KPI.
 */
export function isVerifiedPublicPlacementSite(
  site: {
    status: string;
    automationAllowed: boolean;
    disabledUntil: Date | null;
    executorType: string;
  } & CoherentPublicLinkEvidenceSite &
    PersistedEvidenceCandidateSite,
  now: Date,
  placementSuccessPolicy: PlacementSuccessPolicy
) {
  return (
    site.status === "active" &&
    site.automationAllowed &&
    site.executorType === "playwright" &&
    (!site.disabledUntil || site.disabledUntil.getTime() <= now.getTime()) &&
    site.scenarios.some((scenario) => scenario.status === "active" && scenario.lastSmokeStatus === "succeeded") &&
    hasCoherentSitePersistedOrPublicEvidence(site, placementSuccessPolicy)
  );
}

function dedupeSitesByDomain<T extends { domain: string }>(sites: T[]): T[] {
  const seen = new Set<string>();
  return sites.filter((site) => {
    const domain = normalizeDomain(site.domain);
    if (seen.has(domain)) return false;
    seen.add(domain);
    return true;
  });
}

function hasRunnableCmsBinding(site: {
  id: string;
  executorType: string;
  permissionEvidence?: Array<{
    id: string;
    siteId: string;
    scope: string[];
    revokedAt: Date | null;
    validUntil: Date | null;
  }>;
  publishingCredentials?: Array<{
    id: string;
    siteId: string;
    cmsFamily: string;
    authMethod: string;
    status: string;
    lastProbeStatus: string | null;
    lastProbedAt: Date | null;
  }>;
}, now: Date) {
  if (site.executorType !== "cms_api") return true;
  return !cmsPermissionEvidenceFailure(site.permissionEvidence?.[0], site.id, now)
    && !cmsCredentialRuntimeFailure(site.publishingCredentials?.[0], site.id, now);
}

function isSmokeCandidateSite(site: {
  status: string;
  automationAllowed: boolean;
  permissionSource: string | null;
  executorType: string;
  scenarios: Array<{ status: string; schema: unknown; lastSmokeStatus: string | null; intakeCandidates?: Array<{ analysis?: unknown | null }> }>;
}) {
  if (!site.automationAllowed || !hasExplicitSiteMutationPermission(site) || !PRODUCTION_EXECUTOR_TYPES.has(site.executorType)) return false;
  if (!["candidate", "active", "manual_review"].includes(site.status)) return false;
  const scenario = site.scenarios[0];
  if (!scenario || !["candidate", "active", "manual_review"].includes(scenario.status)) return false;
  return getScenarioSmokeBatchSkipReason(scenario) === null;
}

function isHarnessSite(site: { domain: string; permissionSource: string | null; notes: string | null }) {
  return isInternalHarnessSite(site);
}

function round(value: number) {
  return Math.round(value * 100) / 100;
}
