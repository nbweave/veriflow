import { normalizeDomain } from "@veriflow/shared";
import { classifyPublicPlacementRoute } from "./public-placement-opportunity-census";
import {
  candidatePlacementFamilyFingerprint,
  workbookExampleUrlsFromCandidate
} from "./site-candidate-workbook-priority";

export interface V2PreflightSelectionCandidate {
  id: string;
  domain: string;
  analysis: unknown;
  draftSchema?: unknown;
  updatedAt: Date;
  site: { status: string } | null;
  scenario: { status: string; schema?: unknown } | null;
}

export type ReadOnlyPreflightSelector = "v2" | "workbook_family" | "all_inactive";

export function selectReadOnlyPreflightCandidates<T extends V2PreflightSelectionCandidate>(
  candidates: T[],
  options: { selector: ReadOnlyPreflightSelector; offset: number; limit: number }
): T[] {
  if (options.selector === "v2") {
    return selectV2PreflightCandidates(candidates, options.offset + options.limit).slice(options.offset);
  }
  if (options.selector === "workbook_family") {
    return selectWorkbookFamilyPreflightCandidates(candidates, options.offset, options.limit);
  }
  return selectAllInactivePreflightCandidates(candidates, options.offset, options.limit);
}

/**
 * Prioritizes supplied-workbook domains that share a non-root public surface.
 * Historical routes are selection hints only; the report still requires a
 * fresh live form, exact adapter and current public evidence before grouping.
 */
export function selectWorkbookFamilyPreflightCandidates<T extends V2PreflightSelectionCandidate>(
  candidates: T[],
  offset: number,
  limit: number
) {
  const ordered = candidates
    .filter((candidate) => !(candidate.site?.status === "active" && candidate.scenario?.status === "active"))
    .map((candidate) => ({ candidate, priority: workbookFamilyPriority(candidate) }))
    .filter((entry) => Number.isFinite(entry.priority))
    .sort((left, right) => left.priority - right.priority ||
      left.candidate.updatedAt.getTime() - right.candidate.updatedAt.getTime() ||
      left.candidate.domain.localeCompare(right.candidate.domain));
  const domains = new Set<string>();
  const unique = ordered.filter(({ candidate }) => {
    const domain = normalizedCandidateDomain(candidate.domain);
    if (domains.has(domain)) return false;
    domains.add(domain);
    return true;
  });
  return unique.slice(offset, offset + limit).map((entry) => entry.candidate);
}

export function workbookFamilyPriority(candidate: V2PreflightSelectionCandidate) {
  const domain = normalizedCandidateDomain(candidate.domain);
  const contracts = workbookExampleUrlsFromCandidate(candidate).flatMap((rawUrl) => {
    try {
      const url = new URL(rawUrl);
      if (normalizedCandidateDomain(url.hostname) !== domain) return [];
      return [classifyPublicPlacementRoute(url.toString())];
    } catch {
      return [];
    }
  });
  if (contracts.length === 0) return Number.POSITIVE_INFINITY;
  const familyFingerprint = candidatePlacementFamilyFingerprint(candidate);
  const reusableFingerprint = Boolean(familyFingerprint && !familyFingerprint.startsWith("generic@") && !familyFingerprint.startsWith("workbook_instruction:"));
  const hasPlatformSeed = contracts.some((contract) => contract.startsWith("surface_seed:"));
  const hasLearningCohort = contracts.some((contract) => contract.startsWith("cohort:"));
  if (!reusableFingerprint && !hasPlatformSeed && !hasLearningCohort) return Number.POSITIVE_INFINITY;

  const analysis = record(candidate.analysis);
  const fields = record(record(analysis?.registrationMap)?.fields);
  const hasExactRegistration = record(fields?.email)?.source === "detected" && record(fields?.password)?.source === "detected";
  return (reusableFingerprint ? 0 : hasPlatformSeed ? 100 : 200) - (hasExactRegistration ? 25 : 0);
}

/**
 * Deterministic zero-write pagination over every inactive candidate already
 * admitted by the caller's DB status filter. Bare/www siblings collapse to
 * one normalized domain before offset and limit are applied.
 */
export function selectAllInactivePreflightCandidates<T extends V2PreflightSelectionCandidate>(
  candidates: T[],
  offset: number,
  limit: number
): T[] {
  const ordered = candidates
    .filter((candidate) => !(candidate.site?.status === "active" && candidate.scenario?.status === "active"))
    .slice()
    .sort((left, right) => {
      const leftDomain = normalizedCandidateDomain(left.domain);
      const rightDomain = normalizedCandidateDomain(right.domain);
      return leftDomain.localeCompare(rightDomain) ||
        left.updatedAt.getTime() - right.updatedAt.getTime() ||
        left.id.localeCompare(right.id);
    });
  const domains = new Set<string>();
  const unique = ordered.filter((candidate) => {
    const domain = normalizedCandidateDomain(candidate.domain);
    if (domains.has(domain)) return false;
    domains.add(domain);
    return true;
  });
  return unique.slice(offset, offset + limit);
}

/**
 * Selects the same migration queue used by the stateful v2 preflight command,
 * without reading or changing any state itself. Stored signup routes come
 * first, followed by exact detected registration forms and recoverable legacy
 * preflight failures. One representative is retained per domain.
 */
export function selectV2PreflightCandidates<T extends V2PreflightSelectionCandidate>(
  candidates: T[],
  limit: number
): T[] {
  const eligible = candidates.filter(isV2PreflightCandidateEligible);
  eligible.sort(compareV2PreflightCandidates);

  const domains = new Set<string>();
  const selected: T[] = [];
  for (const candidate of eligible) {
    const domain = normalizedCandidateDomain(candidate.domain);
    if (domains.has(domain)) continue;
    domains.add(domain);
    selected.push(candidate);
    if (selected.length >= limit) break;
  }
  return selected;
}

function normalizedCandidateDomain(domain: string) {
  return normalizeDomain(domain) || domain.trim().toLowerCase().replace(/^www\./, "");
}

export function isV2PreflightCandidateEligible(candidate: V2PreflightSelectionCandidate) {
  if (candidate.site?.status === "active" && candidate.scenario?.status === "active") return false;
  const analysis = record(candidate.analysis);
  const fields = record(record(analysis?.registrationMap)?.fields);
  const email = record(fields?.email);
  const password = record(fields?.password);
  const registrationProbeStatus = String(record(analysis?.registrationProbe)?.status ?? "");
  const learningPreflight = record(analysis?.learningPreflight);
  const exactRegistration = typeof email?.selector === "string" &&
    email.source === "detected" &&
    typeof password?.selector === "string" &&
    password.source === "detected";
  const recoverableHistoricalPreflight = learningPreflight?.strategyVersion !== 2 && (
    !learningPreflight ||
    learningPreflight.status === "not_checked"
  );
  const needsV2Preflight = learningPreflight?.strategyVersion !== 2;
  return ((exactRegistration && needsV2Preflight) || recoverableHistoricalPreflight) &&
    !["queued", "registered"].includes(registrationProbeStatus);
}

export function v2PreflightCandidatePriority(analysisInput: unknown) {
  const analysis = record(analysisInput);
  const registrationMap = record(analysis?.registrationMap);
  const discovered = Array.isArray(registrationMap?.discoveredEntryLinks) ? registrationMap.discoveredEntryLinks : [];
  const hasStoredRegistrationLink = discovered.some((entry) => {
    const item = record(entry);
    return /register|registration|sign[ -]?up|create[ -]?(?:an )?account|join/i.test(`${item?.url ?? ""} ${item?.label ?? ""} ${item?.evidence ?? ""}`);
  });
  if (hasStoredRegistrationLink && record(analysis?.learningPreflight)?.strategyVersion !== 2) return 0;
  const fields = record(registrationMap?.fields);
  if (record(fields?.email)?.source === "detected" && record(fields?.password)?.source === "detected") return 1;
  return 2;
}

function compareV2PreflightCandidates(left: V2PreflightSelectionCandidate, right: V2PreflightSelectionCandidate) {
  const priority = v2PreflightCandidatePriority(left.analysis) - v2PreflightCandidatePriority(right.analysis);
  if (priority !== 0) return priority;
  return checkedAt(left.analysis) - checkedAt(right.analysis) ||
    left.updatedAt.getTime() - right.updatedAt.getTime() ||
    left.domain.localeCompare(right.domain);
}

function checkedAt(analysisInput: unknown) {
  const raw = record(record(analysisInput)?.learningPreflight)?.checkedAt;
  if (typeof raw !== "string") return 0;
  const value = Date.parse(raw);
  return Number.isFinite(value) ? value : 0;
}

function record(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}
