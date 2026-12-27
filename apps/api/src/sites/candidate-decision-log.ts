import { readFreshLearningPreflight, type LearningPreflightStatus } from "./learning-candidate-preflight";

export type CandidateRegistrationOutcome = "not_started" | "pending" | "succeeded" | "failed";

export type CandidateDecisionStage =
  | "candidate"
  | "exact_contract"
  | "viable_preflight"
  | "registration_pending"
  | "registration_succeeded"
  | "registration_failed";

export type CandidateNextDecision =
  | "compile_exact_contract"
  | "refresh_preflight"
  | "ready_for_registration"
  | "await_registration"
  | "repair_registration"
  | "verify_public_link";

export interface CandidateDecisionLogInput {
  id: string;
  domain: string;
  status: string;
  testStatus: string;
  analysis: unknown;
  updatedAt?: Date | string;
}

/**
 * A read-only, canonical current-state decision for one intake candidate.
 *
 * It deliberately does not infer a public link from a Site scalar. The final
 * `confirmed_public_link` KPI is assembled only from the coherent public-link
 * verifier in MVP5 readiness.
 */
export interface CandidateDecisionEvent {
  version: 1;
  candidateId: string;
  domain: string;
  candidateStatus: string;
  testStatus: string;
  stage: CandidateDecisionStage;
  nextDecision: CandidateNextDecision;
  exactContract: {
    present: boolean;
    sources: string[];
  };
  freshPreflight: {
    status: LearningPreflightStatus | "missing_or_expired";
    checkedAt: string | null;
    reason: string | null;
  };
  registration: {
    outcome: CandidateRegistrationOutcome;
    adapter: string | null;
    reason: string | null;
  };
  observedAt: string | null;
}

export interface ConfirmedPublicLinkFunnel {
  version: 1;
  target: number;
  deficit: number;
  stages: {
    candidates: number;
    exactContracts: number;
    viablePreflight: number;
    registrationPending: number;
    registrationSucceeded: number;
    registrationFailed: number;
    confirmedPublicLinks: number;
  };
  registrationOutcomes: Record<CandidateRegistrationOutcome, number>;
}

/**
 * The exact-contract count is intentionally conservative: it recognises only
 * the named contract records written by strict family observers. A generic
 * `registrationMap` or an imported registration URL is not a contract.
 */
export function buildCandidateDecisionEvent(
  candidate: CandidateDecisionLogInput,
  now = new Date()
): CandidateDecisionEvent {
  const analysis = record(candidate.analysis);
  const registrationMap = record(analysis?.registrationMap);
  const contractSources = exactContractSources(registrationMap);
  const fresh = readFreshLearningPreflight(candidate.analysis, now);
  const probe = record(analysis?.registrationProbe);
  const registration = registrationDecision(probe, analysis, registrationMap);

  const stage = stageFor({ exactContract: contractSources.length > 0, preflight: fresh?.status ?? null, registration: registration.outcome });
  return {
    version: 1,
    candidateId: candidate.id,
    domain: candidate.domain,
    candidateStatus: candidate.status,
    testStatus: candidate.testStatus,
    stage,
    nextDecision: nextDecisionFor(stage),
    exactContract: { present: contractSources.length > 0, sources: contractSources },
    freshPreflight: {
      status: fresh?.status ?? "missing_or_expired",
      checkedAt: stringValue(fresh?.checkedAt),
      reason: stringValue(fresh?.reason)
    },
    registration,
    observedAt: isoTimestamp(candidate.updatedAt)
  };
}

export function buildCandidateDecisionLog(
  candidates: CandidateDecisionLogInput[],
  now = new Date()
): CandidateDecisionEvent[] {
  return candidates
    .map((candidate) => buildCandidateDecisionEvent(candidate, now))
    .sort((left, right) => left.domain.localeCompare(right.domain) || left.candidateId.localeCompare(right.candidateId));
}

/**
 * A funnel whose terminal count comes from independently confirmed public
 * links. Intermediate counts are candidate rows because they describe work
 * still moving through the intake pipeline, not production supply.
 */
export function summarizeConfirmedPublicLinkFunnel(
  events: CandidateDecisionEvent[],
  input: { target: number; confirmedPublicLinks: number }
): ConfirmedPublicLinkFunnel {
  const registrationOutcomes: Record<CandidateRegistrationOutcome, number> = {
    not_started: 0,
    pending: 0,
    succeeded: 0,
    failed: 0
  };
  for (const event of events) registrationOutcomes[event.registration.outcome] += 1;

  const target = positiveInteger(input.target, 500);
  const confirmedPublicLinks = nonNegativeInteger(input.confirmedPublicLinks);
  return {
    version: 1,
    target,
    deficit: Math.max(0, target - confirmedPublicLinks),
    stages: {
      candidates: events.length,
      exactContracts: events.filter((event) => event.exactContract.present).length,
      viablePreflight: events.filter((event) => event.freshPreflight.status === "viable").length,
      registrationPending: registrationOutcomes.pending,
      registrationSucceeded: registrationOutcomes.succeeded,
      registrationFailed: registrationOutcomes.failed,
      confirmedPublicLinks
    },
    registrationOutcomes
  };
}

function exactContractSources(registrationMap: Record<string, unknown> | null): string[] {
  if (!registrationMap) return [];
  const contracts: Array<[string, unknown]> = [
    ["extendedRegistration", registrationMap.extendedRegistration],
    ["observedForumRegistration", registrationMap.observedForumRegistration],
    ["bbpressRegistration", registrationMap.bbpressRegistration],
    ["familyBrowserContract", registrationMap.familyBrowserContract],
    ["genericExactRegistration", registrationMap.genericExactRegistration],
    ["observedMybbDiscuzRegistration", registrationMap.observedMybbDiscuzRegistration]
  ];
  return contracts
    .filter(([, contract]) => hasExactContractShape(contract))
    .map(([source]) => source);
}

function hasExactContractShape(input: unknown) {
  const contract = record(input);
  return Boolean(contract && stringValue(contract.kind));
}

function registrationDecision(
  probe: Record<string, unknown> | null,
  analysis: Record<string, unknown> | null,
  registrationMap: Record<string, unknown> | null
) {
  const status = stringValue(probe?.status)?.toLowerCase();
  const outcome: CandidateRegistrationOutcome = status === "registered" || status === "succeeded"
    ? "succeeded"
    : status && ["failed", "terminal_blocked", "rejected", "cancelled"].includes(status)
      ? "failed"
      : status
        ? "pending"
        : "not_started";
  const admission = record(analysis?.admission);
  return {
    outcome,
    adapter: stringValue(probe?.registrationAdapter) ?? stringValue(admission?.registrationAdapter) ?? stringValue(registrationMap?.registrationAdapter),
    reason: stringValue(probe?.reason)
  };
}

function stageFor(input: { exactContract: boolean; preflight: LearningPreflightStatus | null; registration: CandidateRegistrationOutcome }): CandidateDecisionStage {
  if (input.registration === "succeeded") return "registration_succeeded";
  if (input.registration === "failed") return "registration_failed";
  if (input.registration === "pending") return "registration_pending";
  if (input.preflight === "viable") return "viable_preflight";
  if (input.exactContract) return "exact_contract";
  return "candidate";
}

function nextDecisionFor(stage: CandidateDecisionStage): CandidateNextDecision {
  switch (stage) {
    case "registration_succeeded": return "verify_public_link";
    case "registration_failed": return "repair_registration";
    case "registration_pending": return "await_registration";
    case "viable_preflight": return "ready_for_registration";
    case "exact_contract": return "refresh_preflight";
    case "candidate": return "compile_exact_contract";
  }
}

function record(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}

function stringValue(input: unknown): string | null {
  return typeof input === "string" && input.trim() ? input.trim() : null;
}

function isoTimestamp(input: Date | string | undefined): string | null {
  if (!input) return null;
  const value = input instanceof Date ? input : new Date(input);
  return Number.isFinite(value.getTime()) ? value.toISOString() : null;
}

function positiveInteger(value: number, fallback: number) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function nonNegativeInteger(value: number) {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}
