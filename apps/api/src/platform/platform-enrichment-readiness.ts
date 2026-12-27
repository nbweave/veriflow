import { Prisma } from "@prisma/client";

export type EnrichmentObservation = {
  observedAt: Date;
  blockedReason: string | null;
  evidenceCount: number;
  httpStatus: number | null;
  observedEntrypoints: Prisma.JsonValue;
  forms: Prisma.JsonValue;
  observedTargets: Prisma.JsonValue;
  redirectHosts: Prisma.JsonValue;
};

export type EnrichmentReadinessInput = {
  domain: string;
  notes: string | null;
  siteStatus: string;
  automationAllowed: boolean;
  requiresCaptcha: boolean;
  observations: EnrichmentObservation[];
  familyUsefulEnrichment: boolean;
  now?: Date;
  transientCooldownMs: number;
  hasExistingDraft: boolean;
  refreshRequired?: boolean;
};

export type EnrichmentRecommendedMode = "HTTP_READY" | "HTTP_LOW_CONFIDENCE" | "BROWSER_REVIEW_REQUIRED" | "BLOCKED" | "COOLDOWN";

export type EnrichmentReadiness = {
  readinessScore: number;
  readinessReasons: string[];
  exclusionReasons: string[];
  evidenceFreshness: "fresh" | "aging" | "stale" | "none";
  networkHealth: "healthy" | "unhealthy" | "unknown";
  recommendedMode: EnrichmentRecommendedMode;
  strongSignals: string[];
  predictedUsefulProbability: number;
  eligibleForHttpBatch: boolean;
};

const LARGE_ECOSYSTEM = /(?:2gis|sketchup|4shared|500px|8tracks|about\.me|academia|box\.com|accountingweb|dribbble|credly|slides\.com|large-ecosystem-fixture\.example|pr-cy)/i;

export function evaluateEnrichmentReadiness(input: EnrichmentReadinessInput): EnrichmentReadiness {
  const now = input.now ?? new Date();
  const observations = [...input.observations].sort((a, b) => b.observedAt.getTime() - a.observedAt.getTime());
  const latest = observations[0];
  const reasons: string[] = [];
  const exclusions: string[] = [];
  const strong = new Set<string>();
  const historicalReasons = new Set(observations.map((item) => item.blockedReason).filter((value): value is string => Boolean(value)));
  const successful = observations.filter((item) => !item.blockedReason && item.evidenceCount > 0 && isSuccessStatus(item.httpStatus));
  const hasRobotsOrPolicyBlock = historicalReasons.has("robots_blocked") || historicalReasons.has("operator_or_policy_denied") || historicalReasons.has("policy_blocked");
  const hasNoUseful = historicalReasons.has("no_useful_evidence");
  const hasNetworkFailure = observations.some((item) => item.blockedReason === "dns_error" || item.blockedReason === "tls_error");
  const latestNetworkFailure = latest?.blockedReason === "dns_error" || latest?.blockedReason === "tls_error";
  const latestNetworkFailureWithinCooldown = Boolean(latestNetworkFailure && now.getTime() - latest!.observedAt.getTime() < input.transientCooldownMs);
  const has401or403 = observations.some((item) => item.httpStatus === 401 || item.httpStatus === 403);
  const externalRedirect = observations.some((item) => jsonArray(item.redirectHosts).some((host) => typeof host === "string" && host !== input.domain));
  const accountOrApi = /^(?:account|api)\./i.test(input.domain);
  const hardGate = input.requiresCaptcha;
  const ecosystemRisk = LARGE_ECOSYSTEM.test(input.domain);
  const observedEntrypoint = successful.some((item) => Object.keys(jsonObject(item.observedEntrypoints)).length > 0);
  const observedForm = successful.some((item) => jsonArray(item.forms).length > 0 || jsonArray(item.observedTargets).length >= 2);
  const freshness = evidenceFreshness(latest?.observedAt, now);
  const refreshableSite = Boolean(input.refreshRequired && ["candidate", "active", "placement_only"].includes(input.siteStatus));

  if (input.siteStatus !== "candidate" && !refreshableSite) exclusions.push(`site_status_${input.siteStatus}`);
  if (!input.automationAllowed) exclusions.push("automation_policy_unknown");
  if (hasRobotsOrPolicyBlock) exclusions.push(hasRobotsOrPolicyBlock ? "robots_or_policy_blocked" : "policy_blocked");
  if (latestNetworkFailureWithinCooldown) exclusions.push("network_cooldown_active");
  if (hasNoUseful && !input.refreshRequired) exclusions.push("previous_no_useful_evidence_requires_new_mode");
  if (has401or403) exclusions.push("http_auth_or_forbidden");
  if (externalRedirect) exclusions.push("external_redirect_observed");
  if (accountOrApi) exclusions.push("account_or_api_subdomain");
  if (hardGate) exclusions.push("hard_human_gate");
  if (ecosystemRisk) exclusions.push("large_ecosystem_or_bot_wall_risk");
  if (input.hasExistingDraft && !input.refreshRequired) exclusions.push("existing_ai_draft_not_reenriched_in_http_batch");

  let score = 0;
  if (successful.length) { score += 35; reasons.push("previous_http_success"); strong.add("previous_http_success"); }
  const evidence = Math.min(20, Math.max(...successful.map((item) => item.evidenceCount), 0));
  if (evidence) { score += evidence; reasons.push(`previous_evidence_${evidence}`); }
  if (observedEntrypoint) { score += 18; reasons.push("observed_same_host_entrypoint"); strong.add("observed_path"); }
  if (observedForm) { score += 12; reasons.push("observed_form_signature"); strong.add("previous_form"); }
  if (input.familyUsefulEnrichment) { score += 15; reasons.push("family_cluster_prior_useful_enrichment"); strong.add("family_useful_enrichment"); }
  if (successful.some((item) => now.getTime() - item.observedAt.getTime() <= 7 * 24 * 60 * 60 * 1000)) { score += 10; reasons.push("recent_successful_http"); strong.add("recent_successful_http"); }
  if (hasNetworkFailure) { score -= 25; reasons.push("historical_network_failure"); }
  if (freshness === "stale") { score -= 10; reasons.push("stale_observation"); }
  score = Math.max(0, Math.min(100, score));

  let recommendedMode: EnrichmentRecommendedMode = "HTTP_LOW_CONFIDENCE";
  if (hasRobotsOrPolicyBlock || has401or403 || externalRedirect || accountOrApi || hardGate || ecosystemRisk || !input.automationAllowed || input.siteStatus !== "candidate" && !refreshableSite) recommendedMode = "BLOCKED";
  else if (latestNetworkFailureWithinCooldown) recommendedMode = "COOLDOWN";
  else if (!input.refreshRequired && (hasNoUseful || input.hasExistingDraft)) recommendedMode = "BROWSER_REVIEW_REQUIRED";
  else if (strong.size >= 2 && score >= 35) recommendedMode = "HTTP_READY";

  const eligible = recommendedMode === "HTTP_READY" && exclusions.length === 0;
  const probability = eligible ? round(Math.min(.9, .12 + score / 140), 3) : 0;
  return { readinessScore: score, readinessReasons: reasons, exclusionReasons: exclusions, evidenceFreshness: freshness, networkHealth: successful.length ? "healthy" : hasNetworkFailure ? "unhealthy" : "unknown", recommendedMode, strongSignals: [...strong].sort(), predictedUsefulProbability: probability, eligibleForHttpBatch: eligible };
}

export function calibrationByBucket(values: Array<{ readinessScore: number; predictedUsefulProbability: number; useful: boolean }>) {
  const buckets = [[0, 24], [25, 49], [50, 74], [75, 100]] as const;
  return buckets.map(([min, max]) => {
    const rows = values.filter((value) => value.readinessScore >= min && value.readinessScore <= max);
    const predicted = rows.length ? rows.reduce((sum, row) => sum + row.predictedUsefulProbability, 0) / rows.length : 0;
    const actual = rows.length ? rows.filter((row) => row.useful).length / rows.length : 0;
    return { bucket: `${min}-${max}`, sites: rows.length, predictedUsefulRate: round(predicted, 3), actualUsefulRate: round(actual, 3) };
  });
}

/** Wilson interval keeps a tiny early sample visibly uncertain instead of
 * presenting its observed conversion rate as a precise forecast. */
export function wilsonUsefulRateInterval(successes: number, attempts: number, z = 1.96) {
  if (attempts <= 0) return { lower: 0, upper: 1, confidence: .95 };
  const rate = successes / attempts;
  const denominator = 1 + z ** 2 / attempts;
  const center = (rate + z ** 2 / (2 * attempts)) / denominator;
  const margin = z * Math.sqrt((rate * (1 - rate) + z ** 2 / (4 * attempts)) / attempts) / denominator;
  return { lower: round(Math.max(0, center - margin), 3), upper: round(Math.min(1, center + margin), 3), confidence: .95 };
}

function evidenceFreshness(value: Date | undefined, now: Date): "fresh" | "aging" | "stale" | "none" {
  if (!value) return "none";
  const age = now.getTime() - value.getTime();
  if (age <= 7 * 24 * 60 * 60 * 1000) return "fresh";
  if (age <= 30 * 24 * 60 * 60 * 1000) return "aging";
  return "stale";
}
function jsonArray(value: Prisma.JsonValue) { return Array.isArray(value) ? value : []; }
function jsonObject(value: Prisma.JsonValue) { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
function isSuccessStatus(status: number | null) { return status !== null && status >= 200 && status < 400; }
function round(value: number, precision: number) { const scale = 10 ** precision; return Math.round(value * scale) / scale; }
