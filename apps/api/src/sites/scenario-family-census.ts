import { buildScenarioFamilyPlans, type ScenarioFamilyPattern } from "./scenario-family-conveyor";
import { readFreshLearningPreflight } from "./learning-candidate-preflight";
import { extractLearningExamples, selectCurrentDomainRepresentatives } from "./site-learning.service";

export interface ScenarioFamilyCensusCandidate {
  id: string;
  domain: string;
  url: string;
  status: string;
  testStatus: string;
  analysis: unknown;
  draftSchema: unknown;
  updatedAt?: Date | string;
  batch?: { source: string } | null;
  site?: { status: string; disabledUntil?: Date | string | null } | null;
  scenario?: { status: string; schema: unknown; lastSmokeStatus?: string | null } | null;
}

export interface ScenarioFamilyCensusPattern extends ScenarioFamilyPattern {
  failureCount?: number;
  failedDomains?: string[];
  lastErrorClass?: string | null;
}

export interface ScenarioFamilyCensusReport {
  counts: {
    candidateRows: number;
    representativeDomains: number;
    duplicateDomainRows: number;
    families: number;
    reusableFamilies: number;
    individualFamilies: number;
    canaryFamilies: number;
    verifiedExpansionFamilies: number;
  };
  families: ScenarioFamilyCensusFamily[];
}

export interface ScenarioFamilyCensusFamily {
  fingerprint: string;
  placementType: string;
  mode: "individual" | "canary" | "verified_expansion";
  uniqueDomainCount: number;
  limits: { maxBatchSize: number; maxConcurrency: number };
  statuses: {
    candidate: Record<string, number>;
    test: Record<string, number>;
    site: Record<string, number>;
    scenario: Record<string, number>;
    smoke: Record<string, number>;
    preflight: Record<string, number>;
  };
  blockers: Record<string, number>;
  pattern: {
    id: string;
    status: string;
    successCount: number;
    verifiedDomainCount: number;
    verifiedDomains: string[];
    failureCount: number;
    failedDomains: string[];
    lastErrorClass: string | null;
  } | null;
  candidates: Array<{
    id: string;
    domain: string;
    url: string;
    candidateStatus: string;
    testStatus: string;
    siteStatus: string;
    scenarioStatus: string;
    smokeStatus: string;
    preflightStatus: string;
    blockers: string[];
    publicExamples: string[];
  }>;
}

/**
 * Pure, deterministic census over rows already loaded from the database. It
 * neither refreshes preflight evidence nor creates learning waves.
 */
export function summarizeScenarioFamilyCensus(
  candidateRows: ScenarioFamilyCensusCandidate[],
  patterns: ScenarioFamilyCensusPattern[],
  now = new Date()
): ScenarioFamilyCensusReport {
  const representatives = selectCurrentDomainRepresentatives(candidateRows);
  const prepared = representatives.map((candidate) => {
    const scenarioSchema = candidate.scenario?.schema ?? candidate.draftSchema;
    const examples = extractLearningExamples(candidate.analysis, scenarioSchema);
    const preflight = readFreshLearningPreflight(candidate.analysis, now);
    return {
      candidate,
      examples,
      placementType: classifyExamples(examples),
      score: preflight?.score ?? 0,
      preflightStatus: classifyPreflightStatus(candidate.analysis, now),
      blockers: extractCandidateBlockers(candidate.analysis, now)
    };
  });
  const preparedById = new Map(prepared.map((entry) => [entry.candidate.id, entry]));
  const patternByFamily = new Map(patterns.map((pattern) => [familyKey(pattern.fingerprint, pattern.placementType), pattern]));
  const plans = buildScenarioFamilyPlans(
    prepared.map(({ candidate, examples, placementType, score }) => ({
      id: candidate.id,
      domain: candidate.domain,
      url: candidate.url,
      analysis: candidate.analysis,
      scenarioSchema: candidate.scenario?.schema ?? candidate.draftSchema,
      examples,
      placementType,
      score
    })),
    patterns
  );

  const families = plans.map((plan): ScenarioFamilyCensusFamily => {
    const members = plan.candidateIds
      .map((id) => preparedById.get(id))
      .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry));
    const pattern = patternByFamily.get(familyKey(plan.fingerprint, plan.placementType));
    const verifiedDomains = uniqueStrings(pattern?.successfulDomains ?? []);
    return {
      fingerprint: plan.fingerprint,
      placementType: plan.placementType,
      mode: plan.mode,
      uniqueDomainCount: new Set(members.map((entry) => entry.candidate.domain)).size,
      limits: { maxBatchSize: plan.maxBatchSize, maxConcurrency: plan.maxConcurrency },
      statuses: {
        candidate: countValues(members.map((entry) => entry.candidate.status)),
        test: countValues(members.map((entry) => entry.candidate.testStatus)),
        site: countValues(members.map((entry) => entry.candidate.site?.status ?? "missing")),
        scenario: countValues(members.map((entry) => entry.candidate.scenario?.status ?? "missing")),
        smoke: countValues(members.map((entry) => entry.candidate.scenario?.lastSmokeStatus ?? "not_run")),
        preflight: countValues(members.map((entry) => entry.preflightStatus))
      },
      blockers: countValues(members.flatMap((entry) => entry.blockers)),
      pattern: pattern
        ? {
            id: pattern.id,
            status: pattern.status,
            successCount: pattern.successCount,
            verifiedDomainCount: verifiedDomains.length,
            verifiedDomains,
            failureCount: pattern.failureCount ?? 0,
            failedDomains: uniqueStrings(pattern.failedDomains ?? []),
            lastErrorClass: pattern.lastErrorClass ?? null
          }
        : null,
      candidates: members.slice(0, 10).map(({ candidate, examples, preflightStatus, blockers }) => ({
        id: candidate.id,
        domain: candidate.domain,
        url: candidate.url,
        candidateStatus: candidate.status,
        testStatus: candidate.testStatus,
        siteStatus: candidate.site?.status ?? "missing",
        scenarioStatus: candidate.scenario?.status ?? "missing",
        smokeStatus: candidate.scenario?.lastSmokeStatus ?? "not_run",
        preflightStatus,
        blockers,
        publicExamples: examples.slice(0, 3)
      }))
    };
  });

  return {
    counts: {
      candidateRows: candidateRows.length,
      representativeDomains: representatives.length,
      duplicateDomainRows: candidateRows.length - representatives.length,
      families: families.length,
      reusableFamilies: families.filter((family) => family.mode !== "individual").length,
      individualFamilies: families.filter((family) => family.mode === "individual").length,
      canaryFamilies: families.filter((family) => family.mode === "canary").length,
      verifiedExpansionFamilies: families.filter((family) => family.mode === "verified_expansion").length
    },
    families
  };
}

function classifyExamples(examples: string[]) {
  const value = examples[0]?.toLowerCase() ?? "";
  if (/\/(?:users?|members?|profile|author|u)\b|profile\.aspx/.test(value)) return "profile";
  if (/\?(?:.*(?:post|forum|topic|thread)_?id=)/.test(value)) return "query_based";
  if (/\/(?:forum|topic|thread|discussion)\b/.test(value)) return "forum";
  return value ? "content" : "unknown";
}

function classifyPreflightStatus(analysis: unknown, now: Date) {
  const raw = readRecord(readRecord(analysis)?.learningPreflight);
  if (typeof raw?.status !== "string") return "not_checked";
  return readFreshLearningPreflight(analysis, now) ? raw.status : `stale:${raw.status}`;
}

function extractCandidateBlockers(analysis: unknown, now: Date) {
  const record = readRecord(analysis);
  const registrationMap = readRecord(record?.registrationMap);
  const blockers = Array.isArray(registrationMap?.blockers)
    ? registrationMap.blockers
        .map((item) => typeof item === "string" ? item : readRecord(item)?.type)
        .filter((value): value is string => typeof value === "string" && value.length > 0)
    : [];
  const familyPreflight = readRecord(record?.familyPreflight);
  if (
    familyPreflight?.status === "blocked" &&
    typeof familyPreflight.reasonCode === "string" &&
    typeof familyPreflight.expiresAt === "string" &&
    new Date(familyPreflight.expiresAt).getTime() > now.getTime()
  ) {
    blockers.push(`family_preflight:${familyPreflight.reasonCode}`);
  }
  return uniqueStrings(blockers).sort();
}

function countValues(values: string[]) {
  const counts: Record<string, number> = {};
  for (const value of values) counts[value] = (counts[value] ?? 0) + 1;
  return Object.fromEntries(Object.entries(counts).sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0])));
}

function uniqueStrings(values: string[]) {
  return [...new Set(values.filter(Boolean))].sort();
}

function familyKey(fingerprint: string, placementType: string) {
  return `${fingerprint}\u0000${placementType}`;
}

function readRecord(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}
