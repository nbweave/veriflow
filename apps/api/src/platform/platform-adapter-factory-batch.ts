import { createHash } from "node:crypto";
import {
  parseCanonicalStructuredPageState,
  validateTypedExecutionPlan,
  type StructuredPageState,
} from "@veriflow/shared";
import type { PlannedExecution, VerifiedPublicEvidence } from "./platform-placement-fulfillment";

export type AdapterFactoryPortfolioRoute = "EXISTING_ACCOUNT" | "FRESH_REGISTRATION" | "RESEARCH";

export type AdapterFactoryPortfolioEvidence = Readonly<{
  siteId: string;
  domain: string;
  canonicalOrigin: string;
  policyAdmitted: boolean;
  activeExecutionOwner: boolean;
  blockers: readonly string[];
  route: AdapterFactoryPortfolioRoute;
  family: string;
  score: number;
  currentEvidenceRef: string;
  currentEvidenceAt: string;
  confirmedCredentialId: string | null;
  historicalHints: readonly string[];
}>;

export type FrozenAdapterFactoryBatch = Readonly<{
  schemaVersion: "vnext-adapter-factory-batch/v1";
  generatedAt: string;
  targetLinkId: string;
  entries: ReadonlyArray<AdapterFactoryPortfolioEvidence & Readonly<{ ordinal: number; evidenceHash: string }>>;
  budget: Readonly<{ globalAiBudgetUsd: number; perDomainAiBudgetUsd: number; modelRequestCeilingUsd: number }>;
  limits: Readonly<{
    concurrency: 1;
    maxCandidateRepairsPerDomain: 1;
    maxRegistrationSubmitsPerDomain: 1;
    maxPlacementMutationsPerDomain: 1;
  }>;
  manifestHash: string;
}>;

export type AdapterResearchCandidateState = "DRAFT" | "STATIC_VALIDATED" | "REPLAY_VALIDATED" | "LIVE_VERIFIED";

export type AdapterResearchCandidate = Readonly<{
  schemaVersion: "adapter-research-candidate/v1";
  candidateRef: string;
  fulfillmentRef: string;
  domain: string;
  generatedAt: string;
  state: AdapterResearchCandidateState;
  routability: "UNKNOWN" | "KNOWN";
  certification: "NOT_ELIGIBLE" | "PENDING" | "CERTIFIED";
  route: ReadonlyArray<Readonly<{
    planType: PlannedExecution["plan"]["planType"];
    source: PlannedExecution["source"];
    sourceObservationId: string;
    sourceSemanticStateHash: string;
    resultSemanticStateHash: string | null;
    staticValidation: "PASS";
    replayValidation: "PASS" | "NOT_AVAILABLE";
    plan: PlannedExecution["plan"];
    metrics: PlannedExecution["metrics"];
  }>>;
  repair: Readonly<{ used: number; max: 1 }>;
  unresolvedStages: ReadonlyArray<"REGISTRATION" | "ACCOUNT_PROOF" | "PLACEMENT" | "PUBLIC_VERIFICATION">;
  proof: Readonly<{
    accountProven: boolean;
    placementPersisted: boolean;
    publicEvidenceId: string | null;
  }>;
}>;

export function freezeAdapterFactoryBatch(input: Readonly<{
  evidence: readonly AdapterFactoryPortfolioEvidence[];
  targetLinkId: string;
  globalAiBudgetUsd: number;
  perDomainAiBudgetUsd: number;
  modelRequestCeilingUsd: number;
  generatedAt: string;
}>): FrozenAdapterFactoryBatch {
  boundedRef(input.targetLinkId, "TARGET_LINK_ID");
  iso(input.generatedAt, "GENERATED_AT");
  const budget = {
    globalAiBudgetUsd: money(input.globalAiBudgetUsd, 0.01, 1.25, "GLOBAL_AI_BUDGET"),
    perDomainAiBudgetUsd: money(input.perDomainAiBudgetUsd, input.modelRequestCeilingUsd, 1.15, "PER_DOMAIN_AI_BUDGET"),
    modelRequestCeilingUsd: money(input.modelRequestCeilingUsd, 0.01, 0.26, "MODEL_REQUEST_CEILING"),
  } as const;
  const eligible = input.evidence.map(validateEvidence).filter((entry) =>
    entry.policyAdmitted && !entry.activeExecutionOwner && entry.blockers.length === 0,
  );
  const ranked = [...eligible].sort((left, right) =>
    right.score - left.score || routeRank(left.route) - routeRank(right.route) || left.domain.localeCompare(right.domain),
  );
  const selected: AdapterFactoryPortfolioEvidence[] = [];
  const familyCounts = new Map<string, number>();
  for (const entry of ranked) {
    if ((familyCounts.get(entry.family) ?? 0) >= 2) continue;
    selected.push(entry);
    familyCounts.set(entry.family, (familyCounts.get(entry.family) ?? 0) + 1);
    if (selected.length === 10) break;
  }
  for (const entry of ranked) {
    if (selected.length === 10) break;
    if (!selected.includes(entry)) selected.push(entry);
  }
  if (selected.length !== 10) throw new Error("ADAPTER_FACTORY_BATCH_REQUIRES_TEN_ELIGIBLE_DOMAINS");
  const entries = selected.map((entry, index) => deepFreeze({
    ...entry,
    ordinal: index + 1,
    evidenceHash: contentHash({ ...entry, ordinal: index + 1 }),
  }));
  const manifestBody = {
    schemaVersion: "vnext-adapter-factory-batch/v1" as const,
    generatedAt: input.generatedAt,
    targetLinkId: input.targetLinkId,
    entries,
    budget,
    limits: {
      concurrency: 1 as const,
      maxCandidateRepairsPerDomain: 1 as const,
      maxRegistrationSubmitsPerDomain: 1 as const,
      maxPlacementMutationsPerDomain: 1 as const,
    },
  };
  return deepFreeze({ ...manifestBody, manifestHash: contentHash(manifestBody) });
}

export function validateFrozenAdapterFactoryBatch(input: FrozenAdapterFactoryBatch): FrozenAdapterFactoryBatch {
  if (!input || input.schemaVersion !== "vnext-adapter-factory-batch/v1" || !Array.isArray(input.entries)) throw new Error("ADAPTER_FACTORY_BATCH_MANIFEST_INVALID");
  const refrozen = freezeAdapterFactoryBatch({
    evidence: input.entries.map(({ ordinal: _ordinal, evidenceHash: _evidenceHash, ...entry }) => entry),
    targetLinkId: input.targetLinkId,
    globalAiBudgetUsd: input.budget.globalAiBudgetUsd,
    perDomainAiBudgetUsd: input.budget.perDomainAiBudgetUsd,
    modelRequestCeilingUsd: input.budget.modelRequestCeilingUsd,
    generatedAt: input.generatedAt,
  });
  if (canonicalJson(input) !== canonicalJson(refrozen)) throw new Error("ADAPTER_FACTORY_BATCH_MANIFEST_HASH_MISMATCH");
  return refrozen;
}

export async function compileAdapterResearchCandidate(input: Readonly<{
  fulfillmentRef: string;
  domain: string;
  generatedAt: string;
  plans: ReadonlyArray<Readonly<{
    planned: PlannedExecution;
    sourceState: StructuredPageState;
    resultState?: StructuredPageState;
  }>>;
  accountProven: boolean;
  placementPersisted: boolean;
  verifiedPublic: VerifiedPublicEvidence | null;
  replayValidated?: boolean;
  repairCount: number;
}>): Promise<AdapterResearchCandidate> {
  boundedRef(input.fulfillmentRef, "FULFILLMENT_REF");
  const domain = canonicalDomain(input.domain);
  iso(input.generatedAt, "GENERATED_AT");
  if (!Number.isSafeInteger(input.repairCount) || input.repairCount < 0 || input.repairCount > 1) throw new Error("ADAPTER_CANDIDATE_REPAIR_LIMIT_INVALID");
  if (input.verifiedPublic && input.verifiedPublic.status !== "VERIFIED_PUBLIC") throw new Error("ADAPTER_CANDIDATE_PUBLIC_PROOF_INVALID");

  const route = [] as Array<AdapterResearchCandidate["route"][number]>;
  for (const record of input.plans) {
    const source = parseCanonicalStructuredPageState(record.sourceState);
    if (source.site.canonicalHost !== domain) throw new Error("ADAPTER_CANDIDATE_DOMAIN_MISMATCH");
    const plan = validateTypedExecutionPlan(record.planned.plan, source);
    const result = record.resultState ? parseCanonicalStructuredPageState(record.resultState) : null;
    if (result && result.site.canonicalHost !== domain) throw new Error("ADAPTER_CANDIDATE_RESULT_DOMAIN_MISMATCH");
    // A recorded result alone is not replay proof. The durable fulfillment
    // authority sets replayValidated only after a bound semantic adapter has
    // executed in fresh browser contexts and reached VERIFIED_PUBLIC.
    const replayValidation = input.replayValidated ? "PASS" as const : "NOT_AVAILABLE" as const;
    route.push(deepFreeze({
      planType: plan.planType,
      source: record.planned.source,
      sourceObservationId: source.observationId,
      sourceSemanticStateHash: source.hashes.semanticStateHash,
      resultSemanticStateHash: result?.hashes.semanticStateHash ?? null,
      staticValidation: "PASS" as const,
      replayValidation,
      plan,
      metrics: record.planned.metrics,
    }));
  }

  const allReplay = route.length > 0 && route.every((step) => step.replayValidation === "PASS");
  const state: AdapterResearchCandidateState = input.verifiedPublic
    ? "LIVE_VERIFIED"
    : allReplay
      ? "REPLAY_VALIDATED"
      : route.length
        ? "STATIC_VALIDATED"
        : "DRAFT";
  const unresolvedStages: AdapterResearchCandidate["unresolvedStages"][number][] = [];
  if (!input.accountProven) unresolvedStages.push("REGISTRATION", "ACCOUNT_PROOF");
  if (!input.placementPersisted) unresolvedStages.push("PLACEMENT");
  if (!input.verifiedPublic) unresolvedStages.push("PUBLIC_VERIFICATION");
  const candidateBody = {
    schemaVersion: "adapter-research-candidate/v1" as const,
    fulfillmentRef: input.fulfillmentRef,
    domain,
    state,
    routability: input.verifiedPublic && input.replayValidated ? "KNOWN" as const : "UNKNOWN" as const,
    certification: input.verifiedPublic && input.replayValidated ? "CERTIFIED" as const : input.verifiedPublic ? "PENDING" as const : "NOT_ELIGIBLE" as const,
    route,
    repair: { used: input.repairCount, max: 1 as const },
    unresolvedStages,
    proof: {
      accountProven: input.accountProven,
      placementPersisted: input.placementPersisted,
      publicEvidenceId: input.verifiedPublic?.evidenceId ?? null,
    },
  };
  return deepFreeze({
    ...candidateBody,
    candidateRef: `adapter-research:${digest(candidateBody)}`,
    generatedAt: input.generatedAt,
  });
}

function validateEvidence(input: AdapterFactoryPortfolioEvidence): AdapterFactoryPortfolioEvidence {
  boundedRef(input.siteId, "SITE_ID");
  const domain = canonicalDomain(input.domain);
  const origin = new URL(input.canonicalOrigin);
  if (origin.protocol !== "https:" || origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash || origin.hostname !== domain) throw new Error("ADAPTER_FACTORY_ORIGIN_INVALID");
  if (!Number.isFinite(input.score) || input.score < 0 || input.score > 100) throw new Error("ADAPTER_FACTORY_SCORE_INVALID");
  boundedRef(input.family, "FAMILY");
  boundedRef(input.currentEvidenceRef, "CURRENT_EVIDENCE_REF");
  iso(input.currentEvidenceAt, "CURRENT_EVIDENCE_AT");
  if (input.confirmedCredentialId) boundedRef(input.confirmedCredentialId, "CREDENTIAL_ID");
  if (!Array.isArray(input.blockers) || !Array.isArray(input.historicalHints)) throw new Error("ADAPTER_FACTORY_EVIDENCE_INVALID");
  for (const blocker of input.blockers) if (!/^[A-Z][A-Z0-9_:-]{0,79}$/u.test(blocker)) throw new Error("ADAPTER_FACTORY_BLOCKER_INVALID");
  for (const hint of input.historicalHints) {
    if (!/^[A-Za-z0-9][A-Za-z0-9:._/-]{0,255}$/u.test(hint) || /^(?:sk-|password|cookie|token|secret|authorization)/iu.test(hint)) throw new Error("ADAPTER_FACTORY_HISTORICAL_HINT_INVALID");
  }
  return deepFreeze({ ...input, domain, canonicalOrigin: origin.origin });
}

function canonicalDomain(value: string) {
  const normalized = value.trim().toLowerCase().replace(/^www\./u, "");
  if (!/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/u.test(normalized)) throw new Error("ADAPTER_FACTORY_DOMAIN_INVALID");
  return normalized;
}

function routeRank(route: AdapterFactoryPortfolioRoute) {
  return route === "EXISTING_ACCOUNT" ? 0 : route === "FRESH_REGISTRATION" ? 1 : 2;
}

function money(value: number, minimum: number, maximum: number, code: string) {
  if (!Number.isFinite(value) || value < minimum || value > maximum) throw new Error(`ADAPTER_FACTORY_${code}_INVALID`);
  return Number(value.toFixed(6));
}

function boundedRef(value: unknown, code: string): asserts value is string {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9:._/-]{0,255}$/u.test(value)) throw new Error(`ADAPTER_FACTORY_${code}_INVALID`);
}

function iso(value: string, code: string) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value) || new Date(value).toISOString() !== value) throw new Error(`ADAPTER_FACTORY_${code}_INVALID`);
}

function contentHash(value: unknown) { return `sha256:${digest(value)}`; }
function digest(value: unknown) { return createHash("sha256").update(canonicalJson(value)).digest("hex"); }

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`).join(",")}}`;
  return JSON.stringify(value);
}

function deepFreeze<Value>(value: Value): Value {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}
