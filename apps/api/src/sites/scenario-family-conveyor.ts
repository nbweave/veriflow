import { deriveScenarioFingerprint } from "./scenario-recipe-learner";

/**
 * A family is the smallest safe unit that may be learned together.  Generic
 * sites deliberately remain one-site families: a recipe inferred from one
 * arbitrary domain must never be applied to another arbitrary domain.
 */
export type ScenarioFamilyMode = "individual" | "canary" | "verified_expansion";

export interface ScenarioFamilyCandidate {
  id: string;
  domain: string;
  url: string;
  analysis: unknown;
  scenarioSchema?: unknown;
  examples: string[];
  placementType: string;
  score: number;
}

export interface ScenarioFamilyPattern {
  id: string;
  fingerprint: string;
  placementType: string;
  status: string;
  successCount: number;
  successfulDomains: string[];
}

export interface ScenarioFamilyPlan {
  fingerprint: string;
  placementType: string;
  mode: ScenarioFamilyMode;
  eligibleCount: number;
  candidateIds: string[];
  maxBatchSize: number;
  maxConcurrency: number;
  patternId?: string;
  verifiedDomains: number;
}

export interface ScenarioFamilyConfig {
  fingerprint: string;
  placementType: string;
  mode: ScenarioFamilyMode;
  patternId?: string;
}

export interface FamilyPreflightObservation {
  fingerprint: string;
  domain: string;
  status: string;
  reason?: string | null;
}

export interface FamilyPreflightBlockDecision {
  fingerprint: string;
  reasonCode: string;
  domains: string[];
}

export function buildScenarioFamilyPlans(
  candidates: ScenarioFamilyCandidate[],
  patterns: ScenarioFamilyPattern[]
): ScenarioFamilyPlan[] {
  const grouped = new Map<string, { fingerprint: string; placementType: string; candidates: ScenarioFamilyCandidate[] }>();
  for (const candidate of candidates) {
    const fingerprint = deriveScenarioFingerprint({
      siteUrl: candidate.url,
      exampleUrls: candidate.examples,
      analysis: asRecord(candidate.analysis),
      scenarioSchema: candidate.scenarioSchema
    });
    const key = `${fingerprint}\u0000${candidate.placementType}`;
    const family = grouped.get(key) ?? { fingerprint, placementType: candidate.placementType, candidates: [] };
    family.candidates.push(candidate);
    grouped.set(key, family);
  }

  return [...grouped.values()]
    .map((family) => {
      const pattern = patterns.find(
        (item) => item.fingerprint === family.fingerprint && item.placementType === family.placementType
      );
      const verifiedDomains = new Set(pattern?.successfulDomains ?? []).size;
      const verified = Boolean(pattern && pattern.status === "active" && pattern.successCount >= 3 && verifiedDomains >= 3);
      const mode: ScenarioFamilyMode = verified
        ? "verified_expansion"
        : isReusableFamilyFingerprint(family.fingerprint)
          ? "canary"
          : "individual";
      return {
        fingerprint: family.fingerprint,
        placementType: family.placementType,
        mode,
        eligibleCount: family.candidates.length,
        candidateIds: family.candidates
          .sort((left, right) => right.score - left.score || left.domain.localeCompare(right.domain))
          .map((candidate) => candidate.id),
        maxBatchSize: mode === "verified_expansion" ? 25 : mode === "canary" ? 3 : 1,
        maxConcurrency: mode === "verified_expansion" ? 6 : 1,
        patternId: pattern?.id,
        verifiedDomains
      };
    })
    .sort((left, right) => modeRank(left.mode) - modeRank(right.mode) || right.eligibleCount - left.eligibleCount || left.fingerprint.localeCompare(right.fingerprint));
}

/** Automatic selection never selects an unproven single-site recipe. */
export function selectScenarioFamilyPlan(plans: ScenarioFamilyPlan[], requestedFingerprint?: string) {
  if (requestedFingerprint?.trim()) return plans.find((plan) => plan.fingerprint === requestedFingerprint.trim()) ?? null;
  return plans.find((plan) => plan.mode !== "individual") ?? null;
}

export function enforceScenarioFamilyLimits(
  plan: ScenarioFamilyPlan,
  input: { batchSize: number; maxConcurrency: number; candidateIds?: string[] }
) {
  if (input.batchSize > plan.maxBatchSize) {
    throw new Error(`${familyModeLabel(plan.mode)} allows at most ${plan.maxBatchSize} site(s) per wave`);
  }
  if (input.maxConcurrency > plan.maxConcurrency) {
    throw new Error(`${familyModeLabel(plan.mode)} allows concurrency ${plan.maxConcurrency}`);
  }
  if (plan.mode === "individual" && input.batchSize !== 1) {
    throw new Error("An individual scenario must run as exactly one site");
  }
  if (input.candidateIds?.length && input.candidateIds.some((id) => !plan.candidateIds.includes(id))) {
    throw new Error("Selected candidates do not belong to one scenario family");
  }
}

export function readScenarioFamilyConfig(input: unknown): ScenarioFamilyConfig | null {
  const config = asRecord(input);
  const family = asRecord(config?.family);
  const mode = family?.mode;
  if (
    !family ||
    typeof family.fingerprint !== "string" ||
    typeof family.placementType !== "string" ||
    !["individual", "canary", "verified_expansion"].includes(String(mode))
  ) {
    return null;
  }
  return {
    fingerprint: family.fingerprint,
    placementType: family.placementType,
    mode: mode as ScenarioFamilyMode,
    ...(typeof family.patternId === "string" ? { patternId: family.patternId } : {})
  };
}

export function isReusableFamilyFingerprint(fingerprint: string) {
  return !fingerprint.startsWith("generic@") && !fingerprint.startsWith("workbook_instruction:");
}

/**
 * New and one-site recipes are evidence collection, not a retry queue.  A
 * verified family may continue, but stops as soon as the same failure appears
 * on two different domains in the expansion wave.
 */
export function getScenarioFamilyPauseReason(
  family: ScenarioFamilyConfig | null,
  attempts: Array<{ domain: string; status: string; diagnosticClass?: string | null; reason?: string | null }>
) {
  if (!family) return null;
  const failed = attempts.filter((attempt) => ["failed", "terminal_blocked"].includes(attempt.status));
  if (failed.length === 0) return null;
  if (family.mode !== "verified_expansion") {
    const first = failed[0];
    return `family_${family.mode}_failed:${failureKey(first)}`;
  }
  const byFailure = new Map<string, Set<string>>();
  for (const attempt of failed) {
    const key = failureKey(attempt);
    const domains = byFailure.get(key) ?? new Set<string>();
    domains.add(attempt.domain);
    byFailure.set(key, domains);
  }
  for (const [key, domains] of byFailure) {
    if (domains.size >= 2) return `family_repeat_failure:${key}`;
  }
  return null;
}

/**
 * A family is quarantined before registration when two separate domains prove
 * the same preflight blocker.  This protects a large stale workbook family
 * from consuming browser capacity one domain at a time.
 */
export function findFamilyPreflightBlocks(observations: FamilyPreflightObservation[]): FamilyPreflightBlockDecision[] {
  const grouped = new Map<string, { fingerprint: string; reasonCode: string; domains: Set<string> }>();
  for (const observation of observations) {
    if (observation.status !== "terminal_blocked" || !isReusableFamilyFingerprint(observation.fingerprint)) continue;
    const reasonCode = preflightFailureKey(observation.reason);
    const key = `${observation.fingerprint}\u0000${reasonCode}`;
    const item = grouped.get(key) ?? { fingerprint: observation.fingerprint, reasonCode, domains: new Set<string>() };
    item.domains.add(observation.domain);
    grouped.set(key, item);
  }
  return [...grouped.values()]
    .filter((item) => item.domains.size >= 2)
    .map((item) => ({ fingerprint: item.fingerprint, reasonCode: item.reasonCode, domains: [...item.domains].sort() }))
    .sort((left, right) => left.fingerprint.localeCompare(right.fingerprint) || left.reasonCode.localeCompare(right.reasonCode));
}

function familyModeLabel(mode: ScenarioFamilyMode) {
  if (mode === "verified_expansion") return "A verified family";
  if (mode === "canary") return "A canary family";
  return "An individual scenario";
}

function modeRank(mode: ScenarioFamilyMode) {
  return mode === "verified_expansion" ? 0 : mode === "canary" ? 1 : 2;
}

function failureKey(input: { diagnosticClass?: string | null; reason?: string | null }) {
  const explicit = input.diagnosticClass?.trim();
  if (explicit) return explicit.toLowerCase().slice(0, 80);
  const reason = input.reason?.toLowerCase() ?? "";
  if (/captcha/.test(reason)) return "captcha";
  if (/bot|cloudflare/.test(reason)) return "bot_challenge";
  if (/rate.?limit|429/.test(reason)) return "rate_limit";
  if (/auth|login|sign.?in/.test(reason)) return "auth_wall";
  if (/public|target link|absent/.test(reason)) return "public_link_missing";
  return "runtime";
}

function preflightFailureKey(reason: string | null | undefined) {
  const value = reason?.toLowerCase() ?? "";
  if (/no actionable registration or placement path/.test(value)) return "no_actionable_path";
  if (/http\s*404/.test(value)) return "http_404";
  if (/captcha/.test(value)) return "captcha";
  if (/auth|login|sign.?in/.test(value)) return "auth_wall";
  if (/bot|cloudflare/.test(value)) return "bot_challenge";
  return "preflight_terminal";
}

function asRecord(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}
