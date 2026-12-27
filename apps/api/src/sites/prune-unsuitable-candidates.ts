import { normalizeDomain } from "@veriflow/shared";
import { readFreshLearningPreflight } from "./learning-candidate-preflight";
import { registrationProbeRequiresCaptcha } from "./registration-probe-admission";

export const PRUNE_UNSUITABLE_PRODUCTION_CONFIRMATION = "DELETE_CONFIRMED_UNSUITABLE";

/**
 * A deliberately narrow, read-only classification for physical candidate
 * removal. Terminal does not mean removable: only a fresh v2 probe with
 * explicit evidence that the public route does not exist is eligible.
 */
export interface PruneUnsuitableCandidateSnapshot {
  id: string;
  domain: string;
  status: string;
  testStatus: string;
  queuedTests: number;
  passedTests: number;
  failedTests: number;
  manualReviewTests: number;
  jobIds: string[];
  learningAttemptCount: number;
  analysis: unknown;
  draftSchema: unknown;
  scenario?: {
    schema: unknown;
    lastSmokeStatus: string | null;
    lastSmokeJobId: string | null;
    checkRunCount: number;
  } | null;
  site?: {
    requiresCaptcha: boolean;
    publicLinkClass: string | null;
    publicLinkReason: string | null;
    publicLinkVerifiedAt: Date | null;
    publicLinkSourceJobId: string | null;
    jobCount: number;
    placementCount: number;
    checkRunCount: number;
    cmsCanaryRunItemCount: number;
  } | null;
}

export interface PruneUnsuitableCandidateDecision {
  id: string;
  domain: string;
  normalizedDomain: string;
  eligible: boolean;
  reasons: string[];
}

export interface PruneUnsuitableCandidateDomainPlan {
  domain: string;
  candidateIds: string[];
}

export interface PruneUnsuitableCandidatePlan {
  planned: PruneUnsuitableCandidateDomainPlan[];
  skipped: Array<{ id: string; domain: string; reason: string }>;
}

const HARD_NO_PUBLIC_ROUTE_REASONS = new Set([
  "Public posting is unavailable",
  "No current registration or direct-submission form",
  "Newsletter subscription is not account registration",
  "No actionable registration or placement path",
  "Candidate entry URLs failed public-address validation"
]);

/**
 * Decides whether one candidate can be removed. It is intentionally
 * fail-closed: anything that resembles CAPTCHA or prior workflow activity is
 * retained for the CAPTCHA-aware and historical reconciliation paths.
 */
export function decideUnsuitableCandidatePrune(
  candidate: PruneUnsuitableCandidateSnapshot,
  now = new Date()
): PruneUnsuitableCandidateDecision {
  const reasons: string[] = [];
  if (candidate.status !== "added") reasons.push(`candidate_status:${candidate.status}`);

  if (candidateRequiresCaptcha(candidate)) reasons.push("captcha_requirement");

  const preflight = readV2TerminalHardEvidence(candidate.analysis, now);
  if (!preflight.ok) reasons.push(preflight.reason);

  if (candidateHasWorkflowHistory(candidate)) reasons.push("candidate_workflow_history");
  if (candidateSiteHasWorkflowHistory(candidate.site, candidate.scenario)) reasons.push("site_or_scenario_workflow_history");
  if (hasVerifiedPublicLink(candidate.site)) reasons.push("verified_public_link");

  return {
    id: candidate.id,
    domain: candidate.domain,
    normalizedDomain: normalizeCandidateDomain(candidate.domain),
    eligible: reasons.length === 0,
    reasons
  };
}

/**
 * Domain is the safety unit. A normalized-domain sibling that is not
 * removable keeps the whole domain intact, so duplicate discovery rows can
 * never cause a half-purge of a potentially usable site.
 */
export function planUnsuitableCandidatePrune(
  candidates: PruneUnsuitableCandidateSnapshot[],
  now = new Date()
): PruneUnsuitableCandidatePlan {
  const grouped = new Map<string, Array<{ candidate: PruneUnsuitableCandidateSnapshot; decision: PruneUnsuitableCandidateDecision }>>();
  for (const candidate of candidates) {
    const decision = decideUnsuitableCandidatePrune(candidate, now);
    const entries = grouped.get(decision.normalizedDomain) ?? [];
    entries.push({ candidate, decision });
    grouped.set(decision.normalizedDomain, entries);
  }

  const planned: PruneUnsuitableCandidateDomainPlan[] = [];
  const skipped: Array<{ id: string; domain: string; reason: string }> = [];
  for (const [domain, entries] of [...grouped.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    const blocked = entries.flatMap(({ decision }) => decision.reasons);
    if (blocked.length === 0) {
      planned.push({ domain, candidateIds: entries.map(({ candidate }) => candidate.id).sort() });
      continue;
    }
    for (const { candidate, decision } of entries) {
      const reason = decision.reasons[0] ?? "same_domain_has_protected_candidate";
      skipped.push({
        id: candidate.id,
        domain,
        reason: decision.eligible ? "same_domain_has_protected_candidate" : reason
      });
    }
  }
  return { planned, skipped };
}

export function normalizeCandidateDomain(domain: string) {
  return normalizeDomain(domain) || domain.trim().toLowerCase().replace(/^www\./, "");
}

/**
 * Production is intentionally an explicit operator boundary, including for a
 * dry-run. The value is an exact phrase rather than a boolean so an inherited
 * `true` environment flag can never authorize deletion against production.
 */
export function assertPruneUnsuitableEnvironment(env: {
  NODE_ENV?: string;
  APP_ENV?: string;
  PRUNE_UNSUITABLE_PRODUCTION_CONFIRM?: string;
}) {
  const environment = (env.NODE_ENV ?? env.APP_ENV ?? "").trim().toLowerCase();
  const production = environment === "production";
  if (production && env.PRUNE_UNSUITABLE_PRODUCTION_CONFIRM !== PRUNE_UNSUITABLE_PRODUCTION_CONFIRMATION) {
    throw new Error(`Production prune requires PRUNE_UNSUITABLE_PRODUCTION_CONFIRM=${PRUNE_UNSUITABLE_PRODUCTION_CONFIRMATION}`);
  }
  return { production };
}

function readV2TerminalHardEvidence(analysis: unknown, now: Date): { ok: true } | { ok: false; reason: string } {
  const value = record(record(analysis)?.learningPreflight);
  if (value?.strategyVersion !== 2) return { ok: false, reason: "preflight_not_strategy_v2" };
  const fresh = readFreshLearningPreflight(analysis, now);
  if (!fresh) return { ok: false, reason: "preflight_not_current" };
  if (fresh.status !== "terminal_blocked") return { ok: false, reason: `preflight_not_terminal:${fresh.status}` };
  if (!isHardNoPublicRouteReason(fresh.reason)) return { ok: false, reason: "terminal_evidence_not_hard_no_public_route" };
  return { ok: true };
}

function isHardNoPublicRouteReason(reason: string) {
  return HARD_NO_PUBLIC_ROUTE_REASONS.has(reason) || /^HTTP (404|410|451)$/.test(reason);
}

function candidateRequiresCaptcha(candidate: PruneUnsuitableCandidateSnapshot) {
  // Keep pruning and registration admission on one factual CAPTCHA contract.
  // In particular, do not infer a challenge from generic scenario metadata,
  // a provider name, or a historical preflight policy message: those strings
  // occur on otherwise terminal, removable candidates.
  return registrationProbeRequiresCaptcha({
    analysis: candidate.analysis,
    site: candidate.site ? { requiresCaptcha: candidate.site.requiresCaptcha } : null
  });
}

function candidateHasWorkflowHistory(candidate: PruneUnsuitableCandidateSnapshot) {
  if (candidate.testStatus !== "not_started") return true;
  if (candidate.queuedTests > 0 || candidate.passedTests > 0 || candidate.failedTests > 0 || candidate.manualReviewTests > 0) return true;
  if (candidate.jobIds.length > 0 || candidate.learningAttemptCount > 0) return true;
  const analysis = record(candidate.analysis);
  return hasWorkflowRecord(analysis?.registrationProbe) ||
    hasWorkflowRecord(analysis?.authenticatedMapping) ||
    hasWorkflowRecord(analysis?.authenticatedPlacementMap);
}

function hasWorkflowRecord(value: unknown) {
  const entry = record(value);
  if (!entry) return false;
  const status = typeof entry.status === "string" ? entry.status : "";
  if (status && !["not_started", "not_checked", "pending", "not_required"].includes(status)) return true;
  return ["completedAt", "failedAt", "startedAt", "jobId", "evidence", "artifacts", "assignedUsername", "placedUrl"].some((key) => entry[key] !== undefined && entry[key] !== null);
}

function candidateSiteHasWorkflowHistory(
  site: PruneUnsuitableCandidateSnapshot["site"],
  scenario: PruneUnsuitableCandidateSnapshot["scenario"]
) {
  if (site && (site.jobCount > 0 || site.placementCount > 0 || site.checkRunCount > 0 || site.cmsCanaryRunItemCount > 0)) return true;
  return Boolean(scenario && (scenario.lastSmokeStatus || scenario.lastSmokeJobId || scenario.checkRunCount > 0));
}

function hasVerifiedPublicLink(site: PruneUnsuitableCandidateSnapshot["site"]) {
  return Boolean(site && (
    site.publicLinkVerifiedAt ||
    site.publicLinkSourceJobId ||
    site.publicLinkClass ||
    site.publicLinkReason
  ));
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
