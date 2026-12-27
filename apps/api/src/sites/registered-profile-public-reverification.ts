/**
 * Planning boundary for the one-shot registered-profile evidence lane.  It
 * intentionally derives neither a profile route nor a target URL: both must
 * already be present in the candidate's recorded registration outcome and
 * intake batch.
 */

export const REGISTERED_PROFILE_REVERIFY_STATUS = "testing";
export const REGISTERED_PROFILE_REVERIFY_MAX_CANDIDATES = 25;
export const REGISTERED_PROFILE_REVERIFY_MAX_CONCURRENCY = 4;

export interface RegisteredProfileReverificationCandidate {
  id: string;
  siteId: string | null;
  status: string;
  analysis: unknown;
  batch: { targetUrl: string };
}

export interface RegisteredProfileReverificationPreparation {
  candidateId: string;
  siteId: string | null;
  profileUrl: string;
  targetUrl: string;
}

export interface RegisteredProfileReverificationConfig {
  execute: boolean;
  candidateIds: string[];
  maxCandidates: number;
  concurrency: number;
  timeoutMs: number;
  settleMs: number;
}

/**
 * The route must be an already persisted registration result.  In particular,
 * no family adapter or username-based route builder is allowed to participate
 * in this read-only lane.
 */
export function prepareRegisteredProfileReverificationCandidate(
  candidate: RegisteredProfileReverificationCandidate
): RegisteredProfileReverificationPreparation | null {
  if (candidate.status !== REGISTERED_PROFILE_REVERIFY_STATUS) return null;
  const analysis = record(candidate.analysis);
  const registrationProbe = record(analysis?.registrationProbe);
  if (registrationProbe?.status !== "registered") return null;

  const profileUrl = publicHttpUrl(stringValue(registrationProbe.profileUrl));
  const targetUrl = publicHttpUrl(candidate.batch.targetUrl);
  if (!profileUrl || !targetUrl) return null;

  return {
    candidateId: candidate.id,
    siteId: candidate.siteId,
    profileUrl,
    targetUrl
  };
}

export function planRegisteredProfileReverification(
  candidates: RegisteredProfileReverificationCandidate[],
  options: { candidateIds: string[]; maxCandidates: number }
) {
  const requested = new Set(options.candidateIds);
  const candidateById = new Map(candidates.map((candidate) => [candidate.id, candidate]));
  const planned: RegisteredProfileReverificationPreparation[] = [];
  let ineligible = 0;

  for (const candidateId of options.candidateIds) {
    const candidate = candidateById.get(candidateId);
    const preparation = candidate ? prepareRegisteredProfileReverificationCandidate(candidate) : null;
    if (!preparation || !requested.has(preparation.candidateId)) {
      ineligible += 1;
      continue;
    }
    if (planned.length < options.maxCandidates) planned.push(preparation);
  }

  return {
    requested: options.candidateIds.length,
    loaded: candidates.length,
    eligible: planned.length,
    ineligible,
    planned
  };
}

/**
 * Parses only explicit environment scope.  There is deliberately no pool
 * default and no cursor: an operator must nominate each profile every run.
 */
export function parseRegisteredProfileReverificationConfig(
  environment: NodeJS.ProcessEnv = process.env
): RegisteredProfileReverificationConfig {
  const candidateIds = csv(environment.REGISTERED_PROFILE_OUTCOME_REVERIFY_CANDIDATE_IDS, REGISTERED_PROFILE_REVERIFY_MAX_CANDIDATES);
  if (candidateIds.length === 0) {
    throw new Error("REGISTERED_PROFILE_OUTCOME_REVERIFY_CANDIDATE_IDS is required");
  }
  const maxCandidates = integer(
    environment.REGISTERED_PROFILE_OUTCOME_REVERIFY_MAX_CANDIDATES,
    candidateIds.length,
    1,
    REGISTERED_PROFILE_REVERIFY_MAX_CANDIDATES,
    "REGISTERED_PROFILE_OUTCOME_REVERIFY_MAX_CANDIDATES"
  );
  return {
    execute: exactTrue(environment.REGISTERED_PROFILE_OUTCOME_REVERIFY_EXECUTE),
    candidateIds,
    maxCandidates,
    concurrency: integer(
      environment.REGISTERED_PROFILE_OUTCOME_REVERIFY_CONCURRENCY,
      1,
      1,
      REGISTERED_PROFILE_REVERIFY_MAX_CONCURRENCY,
      "REGISTERED_PROFILE_OUTCOME_REVERIFY_CONCURRENCY"
    ),
    timeoutMs: integer(environment.REGISTERED_PROFILE_OUTCOME_REVERIFY_TIMEOUT_MS, 12_000, 5_000, 30_000, "REGISTERED_PROFILE_OUTCOME_REVERIFY_TIMEOUT_MS"),
    settleMs: integer(environment.REGISTERED_PROFILE_OUTCOME_REVERIFY_SETTLE_MS, 750, 0, 3_000, "REGISTERED_PROFILE_OUTCOME_REVERIFY_SETTLE_MS")
  };
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function stringValue(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Accept credentials-free public HTTP(S) values without resolving or fetching them. */
function publicHttpUrl(value: string | null) {
  if (!value) return null;
  try {
    const parsed = new URL(value);
    if (!parsed.hostname || !["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function csv(value: string | undefined, maxEntries: number) {
  const entries = [...new Set((value ?? "").split(",").map((item) => item.trim()).filter(Boolean))];
  if (entries.length > maxEntries) {
    throw new Error(`REGISTERED_PROFILE_OUTCOME_REVERIFY_CANDIDATE_IDS may contain at most ${maxEntries} candidate ids`);
  }
  return entries;
}

function integer(value: string | undefined, fallback: number, min: number, max: number, name: string) {
  const parsed = value?.trim() ? Number(value) : fallback;
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) throw new Error(`${name} must be integer ${min}..${max}`);
  return parsed;
}

function exactTrue(value: string | undefined) {
  return value?.trim().toLowerCase() === "true";
}
