import { buildAuthenticatedMappingProbeSchema } from "./authenticated-mapping-probe";

/**
 * Read-only mapping waves are deliberately stricter than the targeted mapping
 * endpoint.  They are for first mapping attempts of accounts whose
 * registration job has already succeeded; recovery or adapter-repair retries
 * stay an explicit, individual operation.
 */
export interface AuthenticatedMappingWaveCandidate {
  id: string;
  domain: string;
  siteId?: string | null;
  analysis: unknown;
}

export interface AuthenticatedMappingWaveHistory {
  successfulRegistrationCandidateIds: ReadonlySet<string>;
  attemptedMappingCandidateIds: ReadonlySet<string>;
}

export interface AuthenticatedMappingWavePlan {
  candidateId: string;
  domain: string;
  action: "ready" | "skipped";
  reason: string;
}

export function planAuthenticatedMappingWave(
  candidates: AuthenticatedMappingWaveCandidate[],
  history: AuthenticatedMappingWaveHistory,
  limit: number
) {
  const plans = candidates.map((candidate) => planCandidate(candidate, history));
  const selected = plans
    .filter((plan) => plan.action === "ready")
    .slice(0, limit);
  return {
    plans,
    selected,
    summary: plans.reduce<Record<"ready" | "skipped", number>>((counts, plan) => {
      counts[plan.action] += 1;
      return counts;
    }, { ready: 0, skipped: 0 })
  };
}

export function isUntouchedSuccessfulRegistrationForMapping(
  candidate: AuthenticatedMappingWaveCandidate,
  history: AuthenticatedMappingWaveHistory
) {
  return planCandidate(candidate, history).action === "ready";
}

/**
 * Sprint500 batch registration provisions the same durable
 * SiteAccountCredential as the job-based registration lane, but it does not
 * create a legacy registration_probe Job row. This exact email id links the
 * successful batch result to the credential that authenticated mapping may
 * reuse for a fresh login.
 */
export function sprint500RegisteredEmailAccountId(analysisInput: unknown) {
  const analysis = record(analysisInput);
  const registrationProbe = record(analysis?.registrationProbe);
  const sprint500Registration = record(analysis?.sprint500Registration);
  if (
    registrationProbe?.status !== "registered" ||
    sprint500Registration?.status !== "registered"
  ) {
    return null;
  }
  const emailAccountId = stringValue(sprint500Registration.emailAccountId);
  return emailAccountId ?? null;
}

function planCandidate(
  candidate: AuthenticatedMappingWaveCandidate,
  history: AuthenticatedMappingWaveHistory
): AuthenticatedMappingWavePlan {
  const analysis = record(candidate.analysis);
  const registrationProbe = record(analysis?.registrationProbe);
  if (registrationProbe?.status !== "registered") {
    return skipped(candidate, "No successful registration checkpoint is recorded");
  }
  if (!history.successfulRegistrationCandidateIds.has(candidate.id)) {
    return skipped(candidate, "No succeeded registration job with a reusable mailbox is recorded");
  }
  if (history.attemptedMappingCandidateIds.has(candidate.id)) {
    return skipped(candidate, "Authenticated mapping was already attempted; mass waves never repeat it");
  }

  const mapping = record(analysis?.authenticatedMapping);
  if (mapping) {
    return skipped(candidate, `Authenticated mapping already has status ${String(mapping.status ?? "recorded")}`);
  }
  const placementMap = record(analysis?.authenticatedPlacementMap);
  if (placementMap) {
    return skipped(candidate, "Authenticated placement-map evidence already exists; adapter repair is required");
  }
  if (!buildAuthenticatedMappingProbeSchema(analysis)) {
    return skipped(candidate, "No deterministic read-only authenticated mapping schema is available");
  }
  return { candidateId: candidate.id, domain: candidate.domain, action: "ready", reason: "Successful registration is eligible for its first read-only authenticated mapping" };
}

function skipped(candidate: AuthenticatedMappingWaveCandidate, reason: string): AuthenticatedMappingWavePlan {
  return { candidateId: candidate.id, domain: candidate.domain, action: "skipped", reason };
}

function record(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input)
    ? input as Record<string, unknown>
    : null;
}

function stringValue(input: unknown) {
  return typeof input === "string" && input.trim() ? input.trim() : null;
}
