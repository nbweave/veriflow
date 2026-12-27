import { normalizeDomain } from "@veriflow/shared";
import { deriveCandidateAutoQueueBlockReasons, isCaptchaDetectedFailure } from "./site-candidate-auto-queue-blockers";
import { deriveSiteCandidateRoute } from "./site-candidate-scan";

export interface DeterministicLearningCandidate {
  siteId?: string | null;
  domain: string;
  status?: string;
  testStatus?: string;
  reason?: unknown;
  failedTests?: number;
  manualReviewTests?: number;
  analysis?: unknown | null;
  draftSchema?: unknown | null;
  site?: { requiresCaptcha?: boolean } | null;
  scenario?: { schema?: unknown | null } | null;
}

export interface DeterministicLearningAdmission {
  blockedSiteIds: ReadonlySet<string>;
  blockedDomains: ReadonlySet<string>;
}

const FAILURE_STATUSES = new Set(["failed", "manual_review"]);

export function buildDeterministicLearningAdmission(candidates: DeterministicLearningCandidate[]): DeterministicLearningAdmission {
  const blockedSiteIds = new Set<string>();
  const blockedDomains = new Set<string>();

  for (const candidate of candidates) {
    if (!hasRecordedTerminalAttempt(candidate)) continue;
    if (candidate.siteId) blockedSiteIds.add(candidate.siteId);
    blockedDomains.add(normalizeDomain(candidate.domain));
  }

  return { blockedSiteIds, blockedDomains };
}

export function getDeterministicLearningAdmissionReasons(
  candidate: DeterministicLearningCandidate,
  admission: DeterministicLearningAdmission
) {
  const reasons: string[] = [];
  const directFailureReasons = deriveCandidateAutoQueueBlockReasons(candidate);
  reasons.push(...directFailureReasons);

  if (candidateRequiresCaptcha(candidate)) reasons.push("deterministic_policy:captcha_deferred");
  if (hasRecordedTerminalAttempt(candidate)) reasons.push("deterministic_policy:scenario_change_required");

  const blockedBySibling =
    (candidate.siteId ? admission.blockedSiteIds.has(candidate.siteId) : false) ||
    admission.blockedDomains.has(normalizeDomain(candidate.domain));
  if (!hasRecordedTerminalAttempt(candidate) && blockedBySibling) {
    reasons.push("deterministic_policy:failed_domain_sibling");
  }

  return [...new Set(reasons)];
}

export function candidateRequiresCaptcha(candidate: DeterministicLearningCandidate) {
  if (candidate.site?.requiresCaptcha) return true;
  if (deriveSiteCandidateRoute(candidate.analysis).route === "captcha_review") return true;
  if (isCaptchaDetectedFailure(candidate.reason)) return true;
  return schemaContainsCaptcha(candidate.scenario?.schema ?? candidate.draftSchema);
}

function hasRecordedTerminalAttempt(candidate: DeterministicLearningCandidate) {
  if (!FAILURE_STATUSES.has(candidate.status ?? "")) return false;
  return (
    (candidate.failedTests ?? 0) > 0 ||
    (candidate.manualReviewTests ?? 0) > 0 ||
    Boolean(typeof candidate.reason === "string" && candidate.reason.trim()) ||
    deriveCandidateAutoQueueBlockReasons(candidate).length > 0
  );
}

function schemaContainsCaptcha(schema: unknown) {
  if (!schema || typeof schema !== "object") return false;
  const serialized = JSON.stringify(schema).toLowerCase();
  return /"action":"solve(?:captcha|turnstile)"|"captchakinds":\[/.test(serialized);
}
