import { normalizeDomain } from "@veriflow/shared";
import { exactForumPublicProfileGate } from "./forum-public-profile-preflight";
import { readFreshLearningPreflight } from "./learning-candidate-preflight";
import { readPlacementSuccessPolicy } from "./placement-success-policy";
import { candidateLearningStage, isFamilyPreflightBlocked } from "./site-learning.service";
import {
  selectAllInactivePreflightCandidates,
  type V2PreflightSelectionCandidate
} from "./v2-preflight-candidate-selection";

export interface FullPoolReadOnlyCandidate extends V2PreflightSelectionCandidate {
  url: string;
  status: string;
  draftSchema: unknown;
  site: {
    status: string;
    disabledUntil?: Date | null;
  } | null;
  scenario: { status: string; schema: unknown } | null;
}

export interface FullPoolReadOnlyPreflightOptions {
  execute: boolean;
  stage: number;
  waveSize: number;
  maxWaves: number;
  waveConcurrency: number;
  maxPoolSize: number;
  cursor?: string;
  resetCursor: boolean;
  statePath: string;
  apiBaseUrl: string;
  /**
   * Opt-in recovery mode for the imported pool. It restricts the DB query to
   * `added` rows and removes endpoint no-ops from the planned waves.
   */
  addedOnly: boolean;
}

export interface FullPoolReadOnlyPreflightWave {
  index: number;
  candidateIds: string[];
  firstDomain: string;
  lastDomain: string;
}

export interface FullPoolReadOnlyPreflightPlan {
  stage: number;
  selectedForStage: number;
  remainingFromCursor: number;
  plannedCandidates: number;
  remainingAfterPlan: number;
  waves: FullPoolReadOnlyPreflightWave[];
  currentCursor: string | null;
  nextCursor: string | null;
  completeAfterPlan: boolean;
}

interface FullPoolCursorPayload {
  version: 1;
  stage: number;
  afterDomain: string;
  addedOnly?: true;
}

export interface FullPoolPreflightResponseSummary {
  checked: number;
  counts: Record<string, number>;
  /**
   * Normalized, bounded explanations returned by the read-only endpoint.
   * They are intentionally aggregate-only: the resumable state must never
   * contain candidate ids, URLs, credentials, or page HTML.
   */
  reasons: Record<string, number>;
  familyBlocks: Record<string, number>;
  proxyFallback: {
    attempted: number;
    improved: number;
  };
}

/**
 * Per-run accounting deliberately separates ids nominated by the runner from
 * ids the endpoint actually observed. A candidate can become ineligible
 * between the local snapshot and the POST, so treating a fulfilled HTTP
 * request as a checked candidate used to advance the cursor deceptively.
 */
export interface FullPoolPreflightRunAccounting {
  requested: number;
  checked: number;
  skipped: number;
  errors: number;
}

export interface FullPoolReadOnlyPreflightState {
  version: 1;
  stage: number;
  cursor: string;
  processedCandidates: number;
  checkedCandidates: number;
  completedWaves: number;
  counts: Record<string, number>;
  reasons: Record<string, number>;
  familyBlocks: Record<string, number>;
  proxyFallback: { attempted: number; improved: number };
  completed: boolean;
  updatedAt: string;
}

export function readFullPoolReadOnlyPreflightOptions(
  env: NodeJS.ProcessEnv,
  defaultStatePath: string
): FullPoolReadOnlyPreflightOptions {
  return {
    // Execute is deliberately stricter than an ordinary boolean parser. Only
    // an exact `true` changes persistent candidate evidence.
    execute: exactTrue(env.FULL_POOL_PREFLIGHT_EXECUTE),
    stage: readInteger(env.FULL_POOL_PREFLIGHT_STAGE, 4, 1, 4, "FULL_POOL_PREFLIGHT_STAGE"),
    waveSize: readInteger(env.FULL_POOL_PREFLIGHT_WAVE_SIZE, 25, 1, 25, "FULL_POOL_PREFLIGHT_WAVE_SIZE"),
    // One API preflight wave remains capped at 25 candidates.  A larger
    // number of waves and four independent requests let the coordinator
    // qualify a large imported pool without widening an individual site's
    // browser budget or turning this GET-only process into a write runner.
    maxWaves: readInteger(env.FULL_POOL_PREFLIGHT_MAX_WAVES, 20, 1, 100, "FULL_POOL_PREFLIGHT_MAX_WAVES"),
    waveConcurrency: readInteger(env.FULL_POOL_PREFLIGHT_WAVE_CONCURRENCY, 1, 1, 4, "FULL_POOL_PREFLIGHT_WAVE_CONCURRENCY"),
    maxPoolSize: readInteger(env.FULL_POOL_PREFLIGHT_MAX_POOL_SIZE, 5_000, 100, 5_000, "FULL_POOL_PREFLIGHT_MAX_POOL_SIZE"),
    cursor: nonEmpty(env.FULL_POOL_PREFLIGHT_CURSOR),
    resetCursor: exactTrue(env.FULL_POOL_PREFLIGHT_RESET_CURSOR),
    statePath: nonEmpty(env.FULL_POOL_PREFLIGHT_STATE_PATH) ?? defaultStatePath,
    apiBaseUrl: (nonEmpty(env.FULL_POOL_PREFLIGHT_API_BASE_URL) ?? "http://localhost:4000/api").replace(/\/$/, ""),
    addedOnly: exactTrue(env.FULL_POOL_PREFLIGHT_ADDED_ONLY)
  };
}

export function planFullPoolReadOnlyPreflight(
  candidates: FullPoolReadOnlyCandidate[],
  options: Pick<FullPoolReadOnlyPreflightOptions, "stage" | "waveSize" | "maxWaves" | "cursor"> & { addedOnly?: boolean }
): FullPoolReadOnlyPreflightPlan {
  const cursor = options.cursor ? decodeFullPoolReadOnlyPreflightCursor(options.cursor, options.stage, options.addedOnly) : null;
  const stageCandidates = candidates.filter((candidate) => candidateLearningStage(candidate) === options.stage);
  // Selection must mirror the endpoint's ordinary, explicit-ID preflight
  // admission. Previously the broad mode planned fresh/cooldown/family-blocked
  // rows while the endpoint silently dropped them; the runner then advanced
  // its cursor as if a browser had checked them. Filter those local no-ops
  // before wave construction in every mode.
  const candidatesForSelection = stageCandidates
    .filter((candidate) => !options.addedOnly || candidate.status === "added")
    .filter((candidate) => isExecutableFullPoolReadOnlyPreflightCandidate(candidate));
  const selected = selectAllInactivePreflightCandidates(candidatesForSelection, 0, candidatesForSelection.length);
  const afterDomain = cursor?.afterDomain ?? "";
  const remaining = selected.filter((candidate) => normalizedDomain(candidate.domain).localeCompare(afterDomain) > 0);
  const capacity = options.waveSize * options.maxWaves;
  const planned = remaining.slice(0, capacity);
  const waves: FullPoolReadOnlyPreflightWave[] = [];
  for (let offset = 0; offset < planned.length; offset += options.waveSize) {
    const page = planned.slice(offset, offset + options.waveSize);
    if (!page.length) continue;
    waves.push({
      index: waves.length + 1,
      candidateIds: page.map((candidate) => candidate.id),
      firstDomain: normalizedDomain(page[0].domain),
      lastDomain: normalizedDomain(page[page.length - 1].domain)
    });
  }
  const lastDomain = waves.at(-1)?.lastDomain;
  return {
    stage: options.stage,
    selectedForStage: selected.length,
    remainingFromCursor: remaining.length,
    plannedCandidates: planned.length,
    remainingAfterPlan: Math.max(0, remaining.length - planned.length),
    waves,
    currentCursor: options.cursor ?? null,
    nextCursor: lastDomain ? encodeFullPoolReadOnlyPreflightCursor(options.stage, lastDomain, options.addedOnly) : options.cursor ?? null,
    completeAfterPlan: planned.length === remaining.length
  };
}

/**
 * Mirrors the non-force selection guards in SiteLearningService.preflight for
 * the deliberately narrow added-only census. It only reads in-memory evidence
 * and never changes candidate state.
 */
export function isExecutableAddedReadOnlyPreflightCandidate(
  candidate: FullPoolReadOnlyCandidate,
  now = new Date()
) {
  return candidate.status === "added" && isExecutableFullPoolReadOnlyPreflightCandidate(candidate, now);
}

/** Mirrors non-force explicit-ID admission in SiteLearningService.preflight. */
export function isExecutableFullPoolReadOnlyPreflightCandidate(
  candidate: FullPoolReadOnlyCandidate,
  now = new Date()
) {
  if (["invalid", "duplicate", "promoted"].includes(candidate.status)) return false;
  if (candidate.site?.disabledUntil && candidate.site.disabledUntil > now) return false;
  if (isFamilyPreflightBlocked(candidate.analysis, now)) return false;
  return !readFreshLearningPreflight(candidate.analysis, now) || exactForumPublicProfileGate(candidate.analysis, undefined, {
    allowPersistedOnly: readPlacementSuccessPolicy() === "persisted"
  }).needsPreflight;
}

export function buildFullPoolReadOnlyPreflightRequest(
  wave: FullPoolReadOnlyPreflightWave,
  options: Pick<FullPoolReadOnlyPreflightOptions, "stage">
) {
  return {
    stage: options.stage,
    limit: wave.candidateIds.length,
    candidateIds: [...wave.candidateIds]
  };
}

export function encodeFullPoolReadOnlyPreflightCursor(stage: number, afterDomain: string, addedOnly = false) {
  const payload: FullPoolCursorPayload = {
    version: 1,
    stage,
    afterDomain: normalizedDomain(afterDomain),
    ...(addedOnly ? { addedOnly: true } : {})
  };
  if (!payload.afterDomain) throw new Error("Full-pool preflight cursor requires a domain");
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function decodeFullPoolReadOnlyPreflightCursor(input: string, expectedStage: number, expectedAddedOnly = false): FullPoolCursorPayload {
  if (!input.trim() || input.length > 1_024) throw new Error("FULL_POOL_PREFLIGHT_CURSOR is invalid");
  try {
    const parsed = JSON.parse(Buffer.from(input, "base64url").toString("utf8")) as Partial<FullPoolCursorPayload>;
    if (parsed.version !== 1 || parsed.stage !== expectedStage || typeof parsed.afterDomain !== "string") throw new Error("mismatch");
    if (parsed.addedOnly !== undefined && parsed.addedOnly !== true) throw new Error("mode");
    if ((parsed.addedOnly === true) !== expectedAddedOnly) throw new Error("mode");
    const afterDomain = normalizedDomain(parsed.afterDomain);
    if (!afterDomain) throw new Error("domain");
    return { version: 1, stage: expectedStage, afterDomain, ...(parsed.addedOnly === true ? { addedOnly: true } : {}) };
  } catch {
    throw new Error(`FULL_POOL_PREFLIGHT_CURSOR is invalid or belongs to a different stage or selection mode than ${expectedStage}`);
  }
}

export function summarizeFullPoolPreflightResponses(responses: unknown[]): FullPoolPreflightResponseSummary {
  const summary: FullPoolPreflightResponseSummary = {
    checked: 0,
    counts: {},
    reasons: {},
    familyBlocks: {},
    proxyFallback: { attempted: 0, improved: 0 }
  };
  for (const response of responses) {
    const value = record(response);
    summary.checked += nonNegativeInteger(value?.checked);
    for (const [status, count] of Object.entries(record(value?.counts) ?? {})) {
      summary.counts[status] = (summary.counts[status] ?? 0) + nonNegativeInteger(count);
    }
    for (const candidate of array(value?.candidates)) {
      const item = record(candidate);
      const reason = normalizedReason(item?.reason);
      if (reason) summary.reasons[reason] = (summary.reasons[reason] ?? 0) + 1;
      if (item?.proxyFallbackAttempted === true) summary.proxyFallback.attempted += 1;
      if (item?.proxyFallbackImproved === true) summary.proxyFallback.improved += 1;
    }
    for (const block of array(value?.familyBlocks)) {
      const reasonCode = normalizedFamilyBlockReason(record(block)?.reasonCode);
      if (reasonCode) summary.familyBlocks[reasonCode] = (summary.familyBlocks[reasonCode] ?? 0) + 1;
    }
  }
  summary.reasons = boundedCounts(summary.reasons);
  summary.familyBlocks = boundedCounts(summary.familyBlocks);
  return summary;
}

export function emptyFullPoolPreflightRunAccounting(): FullPoolPreflightRunAccounting {
  return { requested: 0, checked: 0, skipped: 0, errors: 0 };
}

/**
 * A successful endpoint call may still report fewer checked candidates if
 * state changed after the runner selected its explicit ids. Keep that visible
 * in the report; only fulfilled waves are eligible for cursor checkpointing.
 */
export function summarizeFullPoolPreflightWaveOutcome(
  wave: FullPoolReadOnlyPreflightWave,
  response: unknown
): FullPoolPreflightRunAccounting {
  const requested = wave.candidateIds.length;
  const checked = Math.min(requested, summarizeFullPoolPreflightResponses([response]).checked);
  return { requested, checked, skipped: requested - checked, errors: 0 };
}

export function failedFullPoolPreflightWaveOutcome(
  wave: FullPoolReadOnlyPreflightWave
): FullPoolPreflightRunAccounting {
  return { requested: wave.candidateIds.length, checked: 0, skipped: 0, errors: wave.candidateIds.length };
}

export function mergeFullPoolPreflightRunAccounting(
  current: FullPoolPreflightRunAccounting,
  next: FullPoolPreflightRunAccounting
): FullPoolPreflightRunAccounting {
  return {
    requested: current.requested + next.requested,
    checked: current.checked + next.checked,
    skipped: current.skipped + next.skipped,
    errors: current.errors + next.errors
  };
}

export function mergeFullPoolPreflightSummaries(
  current: FullPoolPreflightResponseSummary,
  next: FullPoolPreflightResponseSummary
): FullPoolPreflightResponseSummary {
  const counts = { ...current.counts };
  for (const [status, count] of Object.entries(next.counts)) counts[status] = (counts[status] ?? 0) + count;
  const reasons = { ...current.reasons };
  for (const [reason, count] of Object.entries(next.reasons)) reasons[reason] = (reasons[reason] ?? 0) + count;
  const familyBlocks = { ...current.familyBlocks };
  for (const [reason, count] of Object.entries(next.familyBlocks)) familyBlocks[reason] = (familyBlocks[reason] ?? 0) + count;
  return {
    checked: current.checked + next.checked,
    counts,
    reasons: boundedCounts(reasons),
    familyBlocks: boundedCounts(familyBlocks),
    proxyFallback: {
      attempted: current.proxyFallback.attempted + next.proxyFallback.attempted,
      improved: current.proxyFallback.improved + next.proxyFallback.improved
    }
  };
}

export function advanceFullPoolReadOnlyPreflightState(input: {
  previous: FullPoolReadOnlyPreflightState | null;
  stage: number;
  cursor: string;
  processedThisRun: number;
  completedWavesThisRun: number;
  summary: FullPoolPreflightResponseSummary;
  completed: boolean;
  updatedAt?: string;
}): FullPoolReadOnlyPreflightState {
  const counts = { ...(input.previous?.counts ?? {}) };
  for (const [status, count] of Object.entries(input.summary.counts)) counts[status] = (counts[status] ?? 0) + count;
  const reasons = { ...(input.previous?.reasons ?? {}) };
  for (const [reason, count] of Object.entries(input.summary.reasons)) reasons[reason] = (reasons[reason] ?? 0) + count;
  const familyBlocks = { ...(input.previous?.familyBlocks ?? {}) };
  for (const [reason, count] of Object.entries(input.summary.familyBlocks)) familyBlocks[reason] = (familyBlocks[reason] ?? 0) + count;
  return {
    version: 1,
    stage: input.stage,
    cursor: input.cursor,
    processedCandidates: (input.previous?.processedCandidates ?? 0) + input.processedThisRun,
    checkedCandidates: (input.previous?.checkedCandidates ?? 0) + input.summary.checked,
    completedWaves: (input.previous?.completedWaves ?? 0) + input.completedWavesThisRun,
    counts,
    reasons: boundedCounts(reasons),
    familyBlocks: boundedCounts(familyBlocks),
    proxyFallback: {
      attempted: (input.previous?.proxyFallback.attempted ?? 0) + input.summary.proxyFallback.attempted,
      improved: (input.previous?.proxyFallback.improved ?? 0) + input.summary.proxyFallback.improved
    },
    completed: input.completed,
    updatedAt: input.updatedAt ?? new Date().toISOString()
  };
}

function exactTrue(input: string | undefined) {
  return input?.trim().toLowerCase() === "true";
}

function readInteger(raw: string | undefined, fallback: number, min: number, max: number, name: string) {
  const value = raw === undefined || raw.trim() === "" ? fallback : Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer from ${min} to ${max}`);
  return value;
}

function normalizedDomain(input: string) {
  return normalizeDomain(input) || input.trim().toLowerCase().replace(/^www\./, "");
}

function normalizedReason(input: unknown) {
  if (typeof input !== "string") return null;
  const value = input
    .replace(/https?:\/\/[^\s)]+/gi, "<url>")
    .replace(/\b(?:[a-z0-9-]+\.)+[a-z]{2,}\b/gi, "<domain>")
    .replace(/\s+/g, " ")
    .trim();
  return value ? value.slice(0, 240) : null;
}

function normalizedFamilyBlockReason(input: unknown) {
  if (typeof input !== "string") return null;
  const value = input.trim().toLowerCase().replace(/[^a-z0-9_.:-]+/g, "_").slice(0, 120);
  return value || null;
}

/** Keep the JSON state compact even when a hostile/variable page reason changes per host. */
function boundedCounts(input: Record<string, number>, limit = 50) {
  return Object.fromEntries(Object.entries(input)
    .filter(([, count]) => Number.isInteger(count) && count > 0)
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, limit));
}

function nonEmpty(input: string | undefined) {
  const value = input?.trim();
  return value || undefined;
}

function nonNegativeInteger(input: unknown) {
  return Number.isInteger(input) && Number(input) >= 0 ? Number(input) : 0;
}

function record(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}

function array(input: unknown): unknown[] {
  return Array.isArray(input) ? input : [];
}
