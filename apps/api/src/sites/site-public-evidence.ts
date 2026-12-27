import type { Prisma, ProjectPlacementPolicy, PublicLinkClass } from "@prisma/client";
import { allowsPersistedFallbackPlacement, type PlacementSuccessPolicy } from "./placement-success-policy";

const STRICT_CLASSES: readonly PublicLinkClass[] = ["strict_dofollow"];
const PLACEMENT_ONLY_CLASSES: readonly PublicLinkClass[] = [
  "strict_dofollow",
  "public_nofollow",
  "non_indexable"
];

export const CANONICAL_PUBLIC_VERIFICATION_SOURCES = [
  "vnext_anonymous_browser",
  "agent_anonymous_public_verifier",
] as const;

export function buildAcceptedCanonicalEvidenceWhere(
  projectId: string,
  placementPolicy: ProjectPlacementPolicy,
  projectRunId?: string,
): Prisma.PlacementEvidenceWhereInput {
  return {
    sourceLane: "VNEXT",
    verificationSource: { in: [...CANONICAL_PUBLIC_VERIFICATION_SOURCES] },
    verificationStatus: "verified",
    publicLinkClass: { in: [...allowedPlacementClasses(placementPolicy)] },
    placementConveyorAttempts: {
      some: {
        status: "TERMINAL",
        verifiedPublic: true,
        conveyor: {
          targetLink: { projectId },
          ...(projectRunId ? { projectRunId } : {}),
        },
      },
    },
  };
}

export const HISTORICAL_PUBLIC_LINK_PLACEHOLDER_PREFIX =
  "Backfilled from exact historical";

export interface ExactPlacementEvidence {
  status: string;
  publicLinkClass: string | null;
  publicLinkReason: string | null;
  publicLinkVerifiedAt: Date | string | null;
}

export interface CoherentPublicLinkEvidenceSite {
  id: string;
  domain: string;
  publicLinkClass: string | null;
  publicLinkReason: string | null;
  publicLinkVerifiedAt: Date | string | null;
  publicLinkSourceJobId: string | null;
  scenarios: Array<{
    id: string;
    status: string;
    lastSmokeStatus: string | null;
    lastSmokeJobId: string | null;
    lastSmokeAt: Date | string | null;
  }>;
  publicLinkSourceJob: {
    id: string;
    siteId: string;
    status: string;
    selectionReason: string | null;
    placement: (ExactPlacementEvidence & {
      jobId: string;
      siteId: string;
      placedUrl: string;
    }) | null;
  } | null;
}

export function allowedPlacementClasses(
  placementPolicy: ProjectPlacementPolicy | "strict_only" | "allow_placement_only"
): readonly PublicLinkClass[] {
  return placementPolicy === "strict_only" ? STRICT_CLASSES : PLACEMENT_ONLY_CLASSES;
}

/** Neutral exact-evidence predicate shared by project reconciliation and the
 * canonical engine's final quota fence. */
export function buildCompletedPlacementWhere(
  projectId: Prisma.PlacementWhereInput["projectId"],
  placementPolicy: ProjectPlacementPolicy,
): Prisma.PlacementWhereInput {
  const allowedClasses = allowedPlacementClasses(placementPolicy);
  return {
    projectId,
    status: "succeeded",
    publicLinkVerifiedAt: { not: null },
    publicLinkReason: { notIn: [""] },
    publicLinkClass: allowedClasses.length === 1
      ? allowedClasses[0]
      : { in: [...allowedClasses] },
    NOT: {
      publicLinkReason: {
        startsWith: HISTORICAL_PUBLIC_LINK_PLACEHOLDER_PREFIX,
        mode: "insensitive",
      },
    },
  };
}

export function isExactPlacementAcceptedForPolicy(
  placementPolicy: ProjectPlacementPolicy | "strict_only" | "allow_placement_only",
  placement: ExactPlacementEvidence | null | undefined
): boolean {
  return Boolean(
    placement &&
      placement.status === "succeeded" &&
      allowedPlacementClasses(placementPolicy).includes(placement.publicLinkClass as PublicLinkClass) &&
      isLivePublicLinkVerificationReason(placement.publicLinkReason) &&
      validTimestamp(placement.publicLinkVerifiedAt)
  );
}

/**
 * Site-level qualification is coherent only when it can be traced to the exact
 * verified public Placement produced by a passed active scenario. Scalar Site
 * fields alone are deliberately not accepted as evidence.
 */
export function hasCoherentSitePublicLinkEvidence(
  site: CoherentPublicLinkEvidenceSite
): boolean {
  const sourceJob = site.publicLinkSourceJob;
  const placement = sourceJob?.placement;
  const activeScenarioId = parseSelectionToken(sourceJob?.selectionReason ?? null, "active_scenario:");
  const matchingScenario = site.scenarios.some(
    (scenario) =>
      scenario.status === "active" &&
      scenario.lastSmokeStatus === "succeeded" &&
      Boolean(scenario.lastSmokeJobId) &&
      validTimestamp(scenario.lastSmokeAt) &&
      (scenario.lastSmokeJobId === sourceJob?.id || scenario.id === activeScenarioId)
  );
  const evidenceFinalStateAllowed = site.publicLinkClass === "strict_dofollow"
    ? sourceJob?.status === "succeeded" && placement?.status === "succeeded"
    : (sourceJob?.status === "succeeded" && placement?.status === "succeeded") ||
      (sourceJob?.status === "manual_review" && placement?.status === "manual_review");

  return Boolean(
    site.publicLinkClass &&
      site.publicLinkClass !== "blocked" &&
      isLivePublicLinkVerificationReason(site.publicLinkReason) &&
      validTimestamp(site.publicLinkVerifiedAt) &&
      sourceJob &&
      site.publicLinkSourceJobId === sourceJob.id &&
      sourceJob.siteId === site.id &&
      placement &&
      placement.jobId === sourceJob.id &&
      placement.siteId === site.id &&
      evidenceFinalStateAllowed &&
      placement.publicLinkClass === site.publicLinkClass &&
      placement.publicLinkReason === site.publicLinkReason &&
      isLivePublicLinkVerificationReason(placement.publicLinkReason) &&
      sameTimestamp(placement.publicLinkVerifiedAt, site.publicLinkVerifiedAt) &&
      isPlacedOnSiteDomain(placement.placedUrl, site.domain) &&
      matchingScenario
  );
}

export interface PersistedEvidenceCandidateSite {
  id: string;
  domain: string;
  scenarios: Array<{
    id: string;
    status: string;
    lastSmokeStatus: string | null;
    lastSmokeJobId: string | null;
    lastSmokeAt: Date | string | null;
  }>;
  placements: Array<{
    id: string;
    jobId: string;
    siteId: string;
    status: string;
    publicLinkClass: string | null;
    placedUrl: string;
    job: {
      id: string;
      siteId: string;
      status: string;
      selectionReason: string | null;
    };
  }>;
}

/**
 * A durable but never anonymously-verified success: the placement itself
 * succeeded (bot registered if needed and saved the link) but the site never
 * produced a usable public-link classification — e.g. the placed content is
 * only visible to authenticated users. `publicLinkClass === null` on the
 * Placement row is the durable signal for "not evaluated / not applicable",
 * distinct from `"blocked"` which means verification ran and failed.
 */
function hasCoherentPersistedEvidence(site: PersistedEvidenceCandidateSite): boolean {
  return site.placements.some((placement) => {
    if (placement.status !== "succeeded") return false;
    if (placement.publicLinkClass !== null) return false;
    if (placement.siteId !== site.id) return false;
    const job = placement.job;
    if (!job || job.id !== placement.jobId || job.siteId !== site.id) return false;
    if (job.status !== "succeeded") return false;
    if (!isPlacedOnSiteDomain(placement.placedUrl, site.domain)) return false;

    const activeScenarioId = parseSelectionToken(job.selectionReason ?? null, "active_scenario:");
    return site.scenarios.some(
      (scenario) =>
        scenario.status === "active" &&
        scenario.lastSmokeStatus === "succeeded" &&
        Boolean(scenario.lastSmokeJobId) &&
        validTimestamp(scenario.lastSmokeAt) &&
        (scenario.lastSmokeJobId === job.id || scenario.id === activeScenarioId)
    );
  });
}

/**
 * Strict superset of `hasCoherentSitePublicLinkEvidence`: also accepts a
 * coherent persisted-only success (see `hasCoherentPersistedEvidence`) when
 * the effective `PlacementSuccessPolicy` allows a persisted fallback. Never
 * loosens the existing public-evidence branch.
 */
export function hasCoherentSitePersistedOrPublicEvidence(
  site: CoherentPublicLinkEvidenceSite & PersistedEvidenceCandidateSite,
  policy: PlacementSuccessPolicy
): boolean {
  return (
    hasCoherentSitePublicLinkEvidence(site) ||
    (allowsPersistedFallbackPlacement(policy) && hasCoherentPersistedEvidence(site))
  );
}

export function isLivePublicLinkVerificationReason(reason: string | null | undefined): boolean {
  const normalized = reason?.trim();
  return Boolean(
    normalized &&
      !normalized.toLowerCase().startsWith(HISTORICAL_PUBLIC_LINK_PLACEHOLDER_PREFIX.toLowerCase())
  );
}

function parseSelectionToken(selectionReason: string | null, prefix: string): string | null {
  if (!selectionReason) return null;
  const token = selectionReason
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix));
  return token?.slice(prefix.length) || null;
}

function isPlacedOnSiteDomain(placedUrl: string, domain: string): boolean {
  try {
    const url = new URL(placedUrl);
    if (url.protocol !== "https:" || url.username || url.password || url.port) return false;
    const host = url.hostname.toLowerCase().replace(/^www\./, "");
    const expected = domain.toLowerCase().replace(/^www\./, "");
    return host === expected || host.endsWith(`.${expected}`);
  } catch {
    return false;
  }
}

function sameTimestamp(left: Date | string | null, right: Date | string | null): boolean {
  const leftValue = timestamp(left);
  const rightValue = timestamp(right);
  return leftValue !== null && rightValue !== null && leftValue === rightValue;
}

function validTimestamp(value: Date | string | null): boolean {
  return timestamp(value) !== null;
}

function timestamp(value: Date | string | null): number | null {
  if (!value) return null;
  const result = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(result) ? result : null;
}
