import { createHash } from "node:crypto";
import { canonicalPlacedDomain } from "./placed-site-summary";

export interface SuccessfulPlacementClosureRow {
  placementId: string;
  placementSiteId: string;
  placementDomain: string;
  jobId: string;
  jobSiteId: string;
}

export interface CleanupSiteSnapshot {
  id: string;
  domain: string;
}

export interface CleanupCandidateSnapshot {
  id: string;
  domain: string;
  siteId: string | null;
  scenarioSiteId: string | null;
  jobIds: string[];
  learningJobIds: string[];
}

export interface PlacedInventoryProtectionPlan {
  protectedSiteIds: string[];
  protectedCandidateIds: string[];
  protectedJobIds: string[];
  protectedCanonicalDomains: string[];
  deleteSiteIds: string[];
  deleteCandidateIds: string[];
}

export interface AuxiliaryDomainRowSnapshot {
  id: string;
  domain: string | null;
  rowSha256: string;
}

export interface AuxiliaryDiscoveryCandidateSnapshot extends AuxiliaryDomainRowSnapshot {
  runId: string;
}

export interface AuxiliaryDiscoveryExclusionSnapshot {
  id: string;
  sourceCandidateId: string | null;
  rowSha256: string;
}

export interface AuxiliaryDomainCleanupPlan {
  protectedCanonicalDomains: string[];
  retainedDiscoveryCandidateIds: string[];
  retainedAhrefsMetricCacheIds: string[];
  deleteDiscoveryCandidateIds: string[];
  deleteAhrefsMetricCacheIds: string[];
  affectedDiscoveryRunIds: string[];
  sourceExclusionIdsToNull: string[];
  retainedEvidenceDigest: string;
  deleteEvidenceDigest: string;
  blockers: {
    unresolvedDomains: Array<{
      entity: "DiscoveryCandidate" | "AhrefsMetricCache";
      id: string;
      reason: string;
    }>;
    total: number;
  };
}

export interface DiscoveryRunCleanupPlan {
  deleteRunIds: string[];
  deleteRunEvidenceDigest: string;
  statsUpdates: Array<{ id: string; beforeRowSha256: string; stats: Record<string, unknown> }>;
}

/**
 * Creates the conservative retention closure used by the destructive cleanup.
 * A succeeded Placement protects its own Site. Candidate provenance may be
 * retained by canonical domain or succeeded Job, but an unrelated Site never
 * survives merely because it is a Job-side mismatch or a canonical alias.
 * Callers must reject incoherent Placement/Job relations before execution.
 */
export function buildPlacedInventoryProtectionPlan(input: {
  placements: SuccessfulPlacementClosureRow[];
  sites: CleanupSiteSnapshot[];
  candidates: CleanupCandidateSnapshot[];
}): PlacedInventoryProtectionPlan {
  const protectedJobIds = new Set(input.placements.map((row) => row.jobId));
  const protectedSiteIds = new Set<string>();
  const protectedCanonicalDomains = new Set<string>();

  for (const row of input.placements) {
    protectedSiteIds.add(row.placementSiteId);
    protectedCanonicalDomains.add(canonicalPlacedDomain(row.placementDomain));
  }

  const protectedCandidateIds = new Set<string>();
  for (const candidate of input.candidates) {
    if (
      (candidate.siteId !== null && protectedSiteIds.has(candidate.siteId)) ||
      (candidate.scenarioSiteId !== null && protectedSiteIds.has(candidate.scenarioSiteId)) ||
      protectedCanonicalDomains.has(canonicalPlacedDomain(candidate.domain)) ||
      candidate.jobIds.some((id) => protectedJobIds.has(id)) ||
      candidate.learningJobIds.some((id) => protectedJobIds.has(id))
    ) {
      protectedCandidateIds.add(candidate.id);
    }
  }

  return {
    protectedSiteIds: sorted(protectedSiteIds),
    protectedCandidateIds: sorted(protectedCandidateIds),
    protectedJobIds: sorted(protectedJobIds),
    protectedCanonicalDomains: sorted(protectedCanonicalDomains),
    deleteSiteIds: input.sites.map((site) => site.id).filter((id) => !protectedSiteIds.has(id)).sort(),
    deleteCandidateIds: input.candidates
      .map((candidate) => candidate.id)
      .filter((id) => !protectedCandidateIds.has(id))
      .sort()
  };
}

export function promotablePlacedCandidateIds(
  candidates: CleanupCandidateSnapshot[],
  protectedSiteIds: string[]
) {
  const protectedSites = new Set(protectedSiteIds);
  return candidates
    .filter((candidate) => candidate.siteId !== null && protectedSites.has(candidate.siteId))
    .map((candidate) => candidate.id)
    .sort();
}

export function candidateHasInFlightCleanupWork(input: {
  queuedTests: number;
  testStatus: string;
  jobIds: string[];
  activeJobIds: Set<string>;
}) {
  return input.queuedTests > 0 ||
    input.testStatus === "queued" ||
    input.testStatus === "running" ||
    input.jobIds.some((id) => input.activeJobIds.has(id));
}

/**
 * Builds the canonical placed-domain boundary for disposable discovery
 * candidates and metric cache rows. Policy/history rows are never selected
 * for deletion; only the exclusion links that PostgreSQL will SET NULL are
 * reported for the audit record. Ambiguous domains fail closed.
 */
export function buildAuxiliaryDomainCleanupPlan(input: {
  protectedCanonicalDomains: string[];
  discoveryCandidates: AuxiliaryDiscoveryCandidateSnapshot[];
  discoveryExclusions: AuxiliaryDiscoveryExclusionSnapshot[];
  ahrefsMetricCaches: AuxiliaryDomainRowSnapshot[];
}): AuxiliaryDomainCleanupPlan {
  const protectedDomains = new Set(input.protectedCanonicalDomains.map(canonicalPlacedDomain));
  const unresolvedDomains: AuxiliaryDomainCleanupPlan["blockers"]["unresolvedDomains"] = [];

  const candidateDomains = new Map<string, string>();
  for (const row of input.discoveryCandidates) {
    const resolution = resolveAuxiliaryDomain(row.domain);
    if (resolution.domain) candidateDomains.set(row.id, resolution.domain);
    else unresolvedDomains.push({ entity: "DiscoveryCandidate", id: row.id, reason: resolution.reason });
  }
  const retainedCandidateIds = new Set(input.discoveryCandidates
    .filter((row) => protectedDomains.has(candidateDomains.get(row.id) ?? ""))
    .map((row) => row.id));

  const ahrefsDomains = new Map<string, string>();
  for (const row of input.ahrefsMetricCaches) {
    const resolution = resolveAuxiliaryDomain(row.domain);
    if (resolution.domain) ahrefsDomains.set(row.id, resolution.domain);
    else unresolvedDomains.push({ entity: "AhrefsMetricCache", id: row.id, reason: resolution.reason });
  }

  const retainedAhrefsIds = new Set(input.ahrefsMetricCaches
    .filter((row) => protectedDomains.has(ahrefsDomains.get(row.id) ?? ""))
    .map((row) => row.id));

  const deleteDiscoveryCandidateIds = input.discoveryCandidates
    .map((row) => row.id)
    .filter((id) => !retainedCandidateIds.has(id))
    .sort();
  const deletedDiscoveryCandidates = new Set(deleteDiscoveryCandidateIds);

  const retainedEvidence = [
    ...input.discoveryCandidates.filter((row) => retainedCandidateIds.has(row.id)).map((row) => ["DiscoveryCandidate", row.id, row.rowSha256]),
    ...input.ahrefsMetricCaches.filter((row) => retainedAhrefsIds.has(row.id)).map((row) => ["AhrefsMetricCache", row.id, row.rowSha256])
  ].sort((left, right) => `${left[0]}:${left[1]}`.localeCompare(`${right[0]}:${right[1]}`));
  const deleteEvidence = [
    ...input.discoveryCandidates.filter((row) => deletedDiscoveryCandidates.has(row.id)).map((row) => ["DiscoveryCandidate", row.id, row.rowSha256]),
    ...input.ahrefsMetricCaches.filter((row) => !retainedAhrefsIds.has(row.id)).map((row) => ["AhrefsMetricCache", row.id, row.rowSha256])
  ].sort((left, right) => `${left[0]}:${left[1]}`.localeCompare(`${right[0]}:${right[1]}`));

  return {
    protectedCanonicalDomains: [...protectedDomains].sort(),
    retainedDiscoveryCandidateIds: sorted(retainedCandidateIds),
    retainedAhrefsMetricCacheIds: sorted(retainedAhrefsIds),
    deleteDiscoveryCandidateIds,
    deleteAhrefsMetricCacheIds: input.ahrefsMetricCaches.map((row) => row.id).filter((id) => !retainedAhrefsIds.has(id)).sort(),
    affectedDiscoveryRunIds: [...new Set(input.discoveryCandidates
      .filter((row) => deleteDiscoveryCandidateIds.includes(row.id))
      .map((row) => row.runId))].sort(),
    sourceExclusionIdsToNull: input.discoveryExclusions
      .filter((row) => row.sourceCandidateId !== null && deletedDiscoveryCandidates.has(row.sourceCandidateId))
      .map((row) => row.id)
      .sort(),
    retainedEvidenceDigest: stablePlanSha256(retainedEvidence),
    deleteEvidenceDigest: stablePlanSha256(deleteEvidence),
    blockers: {
      unresolvedDomains: unresolvedDomains.sort((left, right) => `${left.entity}:${left.id}`.localeCompare(`${right.entity}:${right.id}`)),
      total: unresolvedDomains.length
    }
  };
}

export function buildDiscoveryRunCleanupPlan(input: {
  runs: Array<{ id: string; status: string; stats: unknown; rowSha256: string }>;
  candidates: Array<{ id: string; runId: string; status: string; source: string; rejectionReason: string | null }>;
  deleteCandidateIds: string[];
}): DiscoveryRunCleanupPlan {
  const deletedCandidateIds = new Set(input.deleteCandidateIds);
  const retainedCandidatesByRun = new Map<string, typeof input.candidates>();
  for (const candidate of input.candidates) {
    if (deletedCandidateIds.has(candidate.id)) continue;
    const current = retainedCandidatesByRun.get(candidate.runId) ?? [];
    current.push(candidate);
    retainedCandidatesByRun.set(candidate.runId, current);
  }
  const terminalStatuses = new Set(["completed", "failed", "cancelled"]);
  const deleteRunIds = input.runs
    .filter((run) => terminalStatuses.has(run.status) && (retainedCandidatesByRun.get(run.id)?.length ?? 0) === 0)
    .map((run) => run.id)
    .sort();
  const deleteRunIdSet = new Set(deleteRunIds);
  const deleteRunEvidence = input.runs
    .filter((run) => deleteRunIdSet.has(run.id))
    .map((run) => [run.id, run.rowSha256]);
  return {
    deleteRunIds,
    deleteRunEvidenceDigest: stablePlanSha256(deleteRunEvidence),
    statsUpdates: input.runs
      .filter((run) => !deleteRunIdSet.has(run.id))
      .map((run) => ({
        id: run.id,
        beforeRowSha256: run.rowSha256,
        stats: rebuildDiscoveryRunStats(run.stats, retainedCandidatesByRun.get(run.id) ?? [])
      }))
      .filter((update) => {
        const current = input.runs.find((run) => run.id === update.id)?.stats;
        return stablePlanSha256(current) !== stablePlanSha256(update.stats);
      })
      .sort((left, right) => left.id.localeCompare(right.id))
  };
}

export function stablePlanJson(value: unknown): string {
  return JSON.stringify(sortJson(value));
}

export function stablePlanSha256(value: unknown): string {
  return createHash("sha256").update(stablePlanJson(value)).digest("hex");
}

export function stableCleanupPlanSha256(value: unknown): string {
  if (!isRecord(value) || !isRecord(value.placedSummary)) return stablePlanSha256(value);
  const placedSummary = { ...value.placedSummary };
  delete placedSummary.snapshotAt;
  return stablePlanSha256({ ...value, placedSummary });
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson);
  if (!value || typeof value !== "object" || value instanceof Date) return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, sortJson(item)])
  );
}

function sorted(values: Set<string>) {
  return [...values].sort();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function resolveAuxiliaryDomain(domain: string | null): { domain: string | null; reason: string } {
  const fromDomain = canonicalOrNull(domain);
  if (domain?.trim() && fromDomain === null) return { domain: null, reason: "invalid_domain" };
  return fromDomain ? { domain: fromDomain, reason: "resolved" } : { domain: null, reason: "missing_domain" };
}

function canonicalOrNull(value: string | null | undefined) {
  if (!value?.trim()) return null;
  try {
    const trimmed = value.trim();
    if (trimmed.includes("://")) return null;
    const parsed = new URL(`https://${trimmed}/`);
    if (!parsed.hostname || parsed.username || parsed.password || parsed.port || parsed.pathname !== "/" || parsed.search || parsed.hash) return null;
    const canonical = canonicalPlacedDomain(parsed.hostname);
    return canonical || null;
  } catch {
    return null;
  }
}

function rebuildDiscoveryRunStats(
  existing: unknown,
  candidates: Array<{ status: string; source: string; rejectionReason: string | null }>
) {
  const current = existing && typeof existing === "object" && !Array.isArray(existing)
    ? { ...existing as Record<string, unknown> }
    : {};
  const byStatus: Record<string, number> = {};
  const byReason: Record<string, number> = {};
  const bySource: Record<string, number> = {};
  for (const candidate of candidates) {
    byStatus[candidate.status] = (byStatus[candidate.status] ?? 0) + 1;
    bySource[candidate.source] = (bySource[candidate.source] ?? 0) + 1;
    if (candidate.rejectionReason) byReason[candidate.rejectionReason] = (byReason[candidate.rejectionReason] ?? 0) + 1;
  }
  return {
    ...current,
    totalCandidates: candidates.length,
    byStatus: sortedCountRecord(byStatus),
    byReason: sortedCountRecord(byReason),
    bySource: sortedCountRecord(bySource),
    sources: Array.isArray(current.sources) ? current.sources : []
  };
}

function sortedCountRecord(value: Record<string, number>) {
  return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)));
}
