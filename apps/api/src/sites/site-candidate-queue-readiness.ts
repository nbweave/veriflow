import { isReservedExampleTargetUrl } from "./site-candidate-target-url";
import { getSiteCandidateRegistrationGate } from "./site-candidate-test-gate";
import { deriveSiteCandidateRoute, type SiteCandidateRoute } from "./site-candidate-scan";

export interface CandidateQueueReadinessInput {
  requestedTests?: number;
  targetUrl?: string;
  routes: ReadonlySet<SiteCandidateRoute>;
  captchaAllowlistDomains: ReadonlySet<string>;
}

export interface CandidateQueueReadinessCandidate {
  domain: string;
  analysis?: unknown | null;
  requestedTests: number;
  queuedTests: number;
  passedTests: number;
  failedTests: number;
  manualReviewTests: number;
  batch: { targetUrl: string };
}

export function getCandidateQueueReadinessReasons(
  candidate: Pick<CandidateQueueReadinessCandidate, "domain" | "analysis">,
  input: Pick<CandidateQueueReadinessInput, "routes" | "captchaAllowlistDomains">
) {
  const routing = deriveSiteCandidateRoute(candidate.analysis);
  if (!input.routes.has(routing.route)) {
    return [`route_not_selected:${routing.route}`, ...routing.reasons];
  }
  const captchaAllowlisted = routing.route === "captcha_review" && input.captchaAllowlistDomains.has(candidate.domain.toLowerCase());
  if (routing.route === "captcha_review" && !captchaAllowlisted) {
    return ["route_requires_captcha_allowlist", ...routing.reasons];
  }
  if (routing.route !== "test_ready" && !captchaAllowlisted) {
    return [`route_not_queueable:${routing.route}`, ...routing.reasons];
  }

  const testGate = getSiteCandidateRegistrationGate(candidate.analysis, { allowCaptcha: captchaAllowlisted });
  if (!testGate.canQueue && !(captchaAllowlisted && hasOnlyAllowlistedCaptchaGateReasons(testGate.reasons))) {
    return testGate.reasons;
  }

  return [];
}

export function hasCandidateQueueSlot(candidate: CandidateQueueReadinessCandidate, input: Pick<CandidateQueueReadinessInput, "requestedTests" | "targetUrl">) {
  const targetUrl = input.targetUrl ?? candidate.batch.targetUrl;
  if (!isValidHttpUrl(targetUrl) || isReservedExampleTargetUrl(targetUrl)) return false;

  const requestedTests = input.requestedTests ?? candidate.requestedTests;
  if (!Number.isInteger(requestedTests) || requestedTests < 1 || requestedTests > 100) return false;

  const alreadyFinished = candidate.passedTests + candidate.failedTests + candidate.manualReviewTests;
  return requestedTests - alreadyFinished - candidate.queuedTests > 0;
}

export function isValidHttpUrl(value: string | null | undefined) {
  if (!value) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function hasOnlyAllowlistedCaptchaGateReasons(reasons: string[]) {
  return reasons.length > 0 && reasons.every((reason) =>
    reason === "registration_stage:captcha_not_approved" || reason === "registration_stage:bot_challenge_not_approved"
  );
}
