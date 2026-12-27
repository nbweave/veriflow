import { compareDate, matchesSearch } from "../../../lib/list-controls";
import { discoveryExclusionExpiryState } from "../discovery-exclusions";
import { formatDiscoveryReason, formatDiscoverySource, formatDiscoveryStage, formatDiscoveryStatus, matchesAhrefsFilter, toDateInputValue } from "./display";
import type { DiscoveryCandidate, DiscoveryExclusion, DiscoveryProject } from "./types";

export const DEFAULT_CANDIDATE_FILTERS = { search: "", status: "all", source: "all", reason: "all", ahrefs: "all", date: "" };
export type CandidateFilters = typeof DEFAULT_CANDIDATE_FILTERS;
export const DEFAULT_EXCLUSION_FILTERS = { search: "", scope: "all", expiry: "current" };
export type ExclusionFilters = typeof DEFAULT_EXCLUSION_FILTERS;

export function selectRunCandidates(candidates: DiscoveryCandidate[], runId: string | null) {
  return runId ? candidates.filter((candidate) => candidate.runId === runId) : [];
}

export function candidateFilterOptions(candidates: DiscoveryCandidate[]) {
  return {
    sources: Array.from(new Set(candidates.map((candidate) => candidate.source).filter(Boolean))).sort(),
    reasons: Array.from(new Set(candidates.map((candidate) => candidate.rejectionReason).filter((reason): reason is string => Boolean(reason)))).sort()
  };
}

export function filterCandidates(candidates: DiscoveryCandidate[], filters: CandidateFilters) {
  return candidates
    .filter((candidate) => filters.status === "all" || candidate.status === filters.status)
    .filter((candidate) => filters.source === "all" || candidate.source === filters.source)
    .filter((candidate) => filters.reason === "all" || candidate.rejectionReason === filters.reason)
    .filter((candidate) => matchesAhrefsFilter(candidate, filters.ahrefs))
    .filter((candidate) => !filters.date || toDateInputValue(candidate.createdAt) === filters.date)
    .filter((candidate) => matchesSearch(filters.search, [
      candidate.domain, candidate.normalizedUrl, candidate.source, formatDiscoverySource(candidate.source),
      candidate.status, formatDiscoveryStatus(candidate.status), candidate.stage, formatDiscoveryStage(candidate.stage),
      candidate.engine, candidate.rejectionReason, formatDiscoveryReason(candidate.rejectionReason), candidate.title
    ]))
    .sort((left, right) => compareDate(left.createdAt, right.createdAt, "desc"));
}

export function filterExclusions(exclusions: DiscoveryExclusion[], projects: DiscoveryProject[], filters: ExclusionFilters) {
  return exclusions
    .filter((exclusion) => filters.scope === "all" || exclusion.scope === filters.scope)
    .filter((exclusion) => {
      const expiry = discoveryExclusionExpiryState(exclusion.expiresAt);
      if (filters.expiry === "current") return expiry !== "expired";
      if (filters.expiry === "expired") return expiry === "expired";
      if (filters.expiry === "permanent") return expiry === "permanent";
      if (filters.expiry === "temporary") return expiry === "active";
      return true;
    })
    .filter((exclusion) => matchesSearch(filters.search, [
      exclusion.domain, exclusion.url, exclusion.reason, exclusion.user?.email,
      projects.find((project) => project.id === exclusion.projectId)?.number
    ]))
    .sort((left, right) => compareDate(left.createdAt, right.createdAt, "desc"));
}
