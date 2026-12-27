import { normalizeDomain } from "@veriflow/shared";
import { exactDiscourseRegistrationFamilyContract } from "./discourse-family-contract";
import { canonicalEngineId } from "./engine-adapter-registry";
import { isFamilyPreflightBlocked, candidateLearningStage } from "./site-learning.service";
import { readFreshLearningPreflight } from "./learning-candidate-preflight";
import { buildRegistrationProbeSchemaFromAnalysis } from "./registration-probe";
import { exactWordpressRegistrationFamilyContract } from "./wordpress-buddypress-family-contract";
import {
  mergeFullPoolPreflightSummaries,
  summarizeFullPoolPreflightResponses,
  type FullPoolPreflightResponseSummary
} from "./full-pool-read-only-preflight";

const EXACT_REGISTRATION_FAMILIES = [
  "wordpress",
  "buddypress",
  "discourse",
  "nodebb",
  "elgg",
  "phpbb",
  "phpbb2",
  "smf",
  "datalife_engine",
  "xenforo"
] as const;

export type ExactRegistrationFamily = typeof EXACT_REGISTRATION_FAMILIES[number];
export type ExactFamilyPreflightStage = 1 | 2 | 3 | 4 | "all";

/**
 * This intentionally has only the fields required to prove that a candidate
 * belongs to one of the exact, compiled registration families. It does not
 * infer a family from a CMS title, a URL fragment, or a historical example.
 */
export interface ExactFamilyReadOnlyPreflightCandidate {
  id: string;
  domain: string;
  url: string;
  status: string;
  analysis: unknown;
  draftSchema: unknown;
  updatedAt: Date;
  site: {
    status: string;
    disabledUntil?: Date | null;
  } | null;
  scenario: {
    status: string;
    schema: unknown;
  } | null;
  discoveryCandidates?: Array<{ engine: string | null }>;
}

export interface ExactFamilyPreflightSelection {
  candidate: ExactFamilyReadOnlyPreflightCandidate;
  family: ExactRegistrationFamily;
  stage: Exclude<ExactFamilyPreflightStage, "all">;
}

export interface ExactFamilyReadOnlyPreflightOptions {
  execute: boolean;
  selectionStage: ExactFamilyPreflightStage;
  waveSize: number;
  maxWaves: number;
  waveConcurrency: number;
  maxPoolSize: number;
  allowTestingStatus?: boolean;
  cursor?: string;
  resetCursor: boolean;
  statePath: string;
  apiBaseUrl: string;
}

export interface ExactFamilyReadOnlyPreflightCursor {
  version: 1;
  selectionStage: ExactFamilyPreflightStage;
  stage: Exclude<ExactFamilyPreflightStage, "all">;
  afterDomain: string;
  afterId: string;
}

export interface ExactFamilyReadOnlyPreflightWave {
  index: number;
  stage: Exclude<ExactFamilyPreflightStage, "all">;
  candidateIds: string[];
  families: Record<ExactRegistrationFamily, number>;
  first: ExactFamilyReadOnlyPreflightCursor;
  last: ExactFamilyReadOnlyPreflightCursor;
}

export interface ExactFamilyReadOnlyPreflightPlan {
  selectionStage: ExactFamilyPreflightStage;
  selectedCandidates: number;
  selectedFamilies: Record<ExactRegistrationFamily, number>;
  selectedStages: Record<string, number>;
  remainingFromCursor: number;
  plannedCandidates: number;
  remainingAfterPlan: number;
  waves: ExactFamilyReadOnlyPreflightWave[];
  currentCursor: string | null;
  nextCursor: string | null;
  completeAfterPlan: boolean;
}

export interface ExactFamilyReadOnlyPreflightState {
  version: 1;
  selectionStage: ExactFamilyPreflightStage;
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

/**
 * Explicit opt-in options for a mass read-only refresh. The only external
 * operation the companion script can make is POSTing candidate ids to the
 * existing /sites/learning/preflight endpoint, whose browser traversal is
 * strictly GET-only.
 */
export function readExactFamilyReadOnlyPreflightOptions(
  env: NodeJS.ProcessEnv,
  defaultStatePath: string
): ExactFamilyReadOnlyPreflightOptions {
  return {
    execute: exactTrue(env.EXACT_FAMILY_PREFLIGHT_EXECUTE),
    selectionStage: readSelectionStage(env.EXACT_FAMILY_PREFLIGHT_STAGE),
    waveSize: readInteger(env.EXACT_FAMILY_PREFLIGHT_WAVE_SIZE, 25, 1, 25, "EXACT_FAMILY_PREFLIGHT_WAVE_SIZE"),
    maxWaves: readInteger(env.EXACT_FAMILY_PREFLIGHT_MAX_WAVES, 20, 1, 100, "EXACT_FAMILY_PREFLIGHT_MAX_WAVES"),
    waveConcurrency: readInteger(env.EXACT_FAMILY_PREFLIGHT_WAVE_CONCURRENCY, 1, 1, 4, "EXACT_FAMILY_PREFLIGHT_WAVE_CONCURRENCY"),
    maxPoolSize: readInteger(env.EXACT_FAMILY_PREFLIGHT_MAX_POOL_SIZE, 5_000, 100, 5_000, "EXACT_FAMILY_PREFLIGHT_MAX_POOL_SIZE"),
    cursor: nonEmpty(env.EXACT_FAMILY_PREFLIGHT_CURSOR),
    resetCursor: exactTrue(env.EXACT_FAMILY_PREFLIGHT_RESET_CURSOR),
    statePath: nonEmpty(env.EXACT_FAMILY_PREFLIGHT_STATE_PATH) ?? defaultStatePath,
    apiBaseUrl: (nonEmpty(env.EXACT_FAMILY_PREFLIGHT_API_BASE_URL) ?? "http://localhost:4000/api").replace(/\/$/, "")
  };
}

/**
 * A typed contract must validate completely before a candidate can enter this
 * runner. A malformed typed flag is deliberately not treated as a match.
 */
export function exactRegistrationFamilyFor(analysisInput: unknown): ExactRegistrationFamily | null {
  const analysis = record(analysisInput);
  const registrationMap = analysis?.registrationMap;
  const wordpress = exactWordpressRegistrationFamilyContract(registrationMap);
  if (wordpress?.kind === "wordpress_standard_password_reset_v1") return "wordpress";
  if (wordpress?.kind === "wordpress_buddypress_standard_v1") return "buddypress";
  if (exactDiscourseRegistrationFamilyContract(registrationMap)) return "discourse";
  return exactFamilyFromRegistrationAdapter(stringValue(record(safeRegistrationProbeSchemaFromAnalysis(analysisInput))?.registrationAdapter));
}

/**
 * Matches the non-force endpoint's safe admission conditions, except that it
 * adds the exact family contract requirement. In particular, a historical
 * `learningPreflight: { status: "not_checked" }` is not a fresh V2 result and
 * remains eligible for refresh.
 */
export function selectExactFamilyReadOnlyPreflightCandidates(
  candidates: ExactFamilyReadOnlyPreflightCandidate[],
  selectionStage: ExactFamilyPreflightStage,
  now = new Date(),
  options: { allowTestingStatus?: boolean } = {}
): ExactFamilyPreflightSelection[] {
  const eligible = candidates.flatMap((candidate) => {
    if (candidate.status !== "added" && !(options.allowTestingStatus === true && candidate.status === "testing")) return [];
    if (candidate.site?.disabledUntil && candidate.site.disabledUntil > now) return [];
    if (candidate.site?.status === "active" && candidate.scenario?.status === "active") return [];
    if (readFreshLearningPreflight(candidate.analysis, now)) return [];
    const exactFamily = exactRegistrationFamilyFor(candidate.analysis);
    const legacyFamily = exactFamily ? null : legacyGenericExactFamilyFor(candidate);
    const family = exactFamily ?? legacyFamily;
    if (!family) return [];
    // An old family-wide terminal block was recorded before the current
    // exact-family detector existed. A candidate with a generic-exact
    // contract, unambiguous observed engine and *no* preflight evidence gets
    // one GET-only refresh; a recorded terminal/cooldown result never does.
    const foreignFamilyBlockRefresh = Boolean(exactFamily) && canRefreshExactFamilyAfterForeignFamilyBlock(candidate, now);
    if (
      isFamilyPreflightBlocked(candidate.analysis, now) &&
      !(legacyFamily && hasMissingLearningPreflight(candidate.analysis)) &&
      !foreignFamilyBlockRefresh
    ) return [];
    const stage = candidateLearningStage(candidate);
    if (selectionStage !== "all" && stage !== selectionStage) return [];
    return [{ candidate, family, stage } satisfies ExactFamilyPreflightSelection];
  });

  eligible.sort((left, right) => left.stage - right.stage ||
    normalizedDomain(left.candidate.domain).localeCompare(normalizedDomain(right.candidate.domain)) ||
    canonicalDomainPriority(left.candidate.domain) - canonicalDomainPriority(right.candidate.domain) ||
    left.candidate.id.localeCompare(right.candidate.id));

  // Repeated workbook imports can contain bare/www copies. One exact
  // representative per normalized domain keeps endpoint work bounded.
  const domains = new Set<string>();
  return eligible.filter((entry) => {
    const domain = normalizedDomain(entry.candidate.domain);
    if (domains.has(domain)) return false;
    domains.add(domain);
    return true;
  });
}

/**
 * The imported pool contains older generic-exact contracts that predate the
 * specific adapters. They can be refreshed, but only with three independent
 * guards: their compiled/stored adapter remains generic_exact_registration_v1,
 * the recorded preflight is exactly `not_checked`, and an observed engine or
 * registration-map family unambiguously identifies one supported family.
 *
 * A page title, a generic CMS label, a registration URL, or a fingerprint is
 * deliberately never enough. This admits a GET-only refresh, not a future
 * registration permission.
 */
export function legacyGenericExactFamilyFor(candidate: ExactFamilyReadOnlyPreflightCandidate): ExactRegistrationFamily | null {
  const analysis = record(candidate.analysis);
  // Older imports can either store a legacy `not_checked` marker or omit the
  // preflight object. Both need the current GET-only observer; a real
  // terminal/cooldown result never re-enters this selector.
  const legacyPreflight = record(analysis?.learningPreflight);
  if (legacyPreflight && legacyPreflight.status !== "not_checked") return null;
  if (!hasGenericExactRegistrationContract(candidate, analysis)) return null;
  return observedLegacyGenericFamily(candidate, analysis);
}

export function planExactFamilyReadOnlyPreflight(
  candidates: ExactFamilyReadOnlyPreflightCandidate[],
  options: Pick<ExactFamilyReadOnlyPreflightOptions, "selectionStage" | "waveSize" | "maxWaves" | "cursor" | "allowTestingStatus">
): ExactFamilyReadOnlyPreflightPlan {
  const cursor = options.cursor
    ? decodeExactFamilyReadOnlyPreflightCursor(options.cursor, options.selectionStage)
    : null;
  const selected = selectExactFamilyReadOnlyPreflightCandidates(candidates, options.selectionStage, new Date(), {
    allowTestingStatus: options.allowTestingStatus
  });
  const remaining = selected.filter((entry) => !cursor || compareCursor(cursorFor(entry, options.selectionStage), cursor) > 0);
  const waves: ExactFamilyReadOnlyPreflightWave[] = [];
  const planned: ExactFamilyPreflightSelection[] = [];

  for (const entry of remaining) {
    const previous = waves.at(-1);
    const canAppend = previous && previous.stage === entry.stage && previous.candidateIds.length < options.waveSize;
    if (!canAppend) {
      if (waves.length >= options.maxWaves) break;
      const position = cursorFor(entry, options.selectionStage);
      waves.push({
        index: waves.length + 1,
        stage: entry.stage,
        candidateIds: [],
        families: emptyExactFamilyCounts(),
        first: position,
        last: position
      });
    }
    const wave = waves.at(-1)!;
    const position = cursorFor(entry, options.selectionStage);
    wave.candidateIds.push(entry.candidate.id);
    wave.families[entry.family] += 1;
    wave.last = position;
    planned.push(entry);
  }

  const last = waves.at(-1)?.last;
  return {
    selectionStage: options.selectionStage,
    selectedCandidates: selected.length,
    selectedFamilies: familyCounts(selected),
    selectedStages: stageCounts(selected),
    remainingFromCursor: remaining.length,
    plannedCandidates: planned.length,
    remainingAfterPlan: Math.max(0, remaining.length - planned.length),
    waves,
    currentCursor: options.cursor ?? null,
    nextCursor: last ? encodeExactFamilyReadOnlyPreflightCursor(last) : options.cursor ?? null,
    completeAfterPlan: planned.length === remaining.length
  };
}

export function buildExactFamilyReadOnlyPreflightRequest(
  wave: ExactFamilyReadOnlyPreflightWave
) {
  return {
    stage: wave.stage,
    limit: wave.candidateIds.length,
    candidateIds: [...wave.candidateIds],
    exactFamilyReadOnly: true
  };
}

export function encodeExactFamilyReadOnlyPreflightCursor(
  cursor: ExactFamilyReadOnlyPreflightCursor
) {
  const afterDomain = normalizedDomain(cursor.afterDomain);
  const afterId = cursor.afterId.trim();
  if (!afterDomain || !afterId) throw new Error("Exact-family preflight cursor requires domain and id");
  return Buffer.from(JSON.stringify({
    version: 1,
    selectionStage: cursor.selectionStage,
    stage: cursor.stage,
    afterDomain,
    afterId
  } satisfies ExactFamilyReadOnlyPreflightCursor), "utf8").toString("base64url");
}

export function decodeExactFamilyReadOnlyPreflightCursor(
  input: string,
  expectedSelectionStage: ExactFamilyPreflightStage
): ExactFamilyReadOnlyPreflightCursor {
  if (!input.trim() || input.length > 1_024) throw new Error("EXACT_FAMILY_PREFLIGHT_CURSOR is invalid");
  try {
    const parsed = JSON.parse(Buffer.from(input, "base64url").toString("utf8")) as Partial<ExactFamilyReadOnlyPreflightCursor>;
    const selectionStage = parsed.selectionStage;
    const stage = parsed.stage;
    const afterDomain = normalizedDomain(typeof parsed.afterDomain === "string" ? parsed.afterDomain : "");
    const afterId = typeof parsed.afterId === "string" ? parsed.afterId.trim() : "";
    if (
      parsed.version !== 1 ||
      selectionStage !== expectedSelectionStage ||
      !isStage(stage) ||
      !afterDomain ||
      !afterId
    ) throw new Error("invalid");
    return { version: 1, selectionStage, stage, afterDomain, afterId };
  } catch {
    throw new Error("EXACT_FAMILY_PREFLIGHT_CURSOR is invalid or belongs to a different stage selection");
  }
}

export function advanceExactFamilyReadOnlyPreflightState(input: {
  previous: ExactFamilyReadOnlyPreflightState | null;
  selectionStage: ExactFamilyPreflightStage;
  cursor: string;
  processedThisRun: number;
  completedWavesThisRun: number;
  summary: FullPoolPreflightResponseSummary;
  completed: boolean;
  updatedAt?: string;
}): ExactFamilyReadOnlyPreflightState {
  const merged = mergeFullPoolPreflightSummaries({
    checked: input.previous?.checkedCandidates ?? 0,
    counts: input.previous?.counts ?? {},
    reasons: input.previous?.reasons ?? {},
    familyBlocks: input.previous?.familyBlocks ?? {},
    proxyFallback: input.previous?.proxyFallback ?? { attempted: 0, improved: 0 }
  }, input.summary);
  return {
    version: 1,
    selectionStage: input.selectionStage,
    cursor: input.cursor,
    processedCandidates: (input.previous?.processedCandidates ?? 0) + input.processedThisRun,
    checkedCandidates: merged.checked,
    completedWaves: (input.previous?.completedWaves ?? 0) + input.completedWavesThisRun,
    counts: merged.counts,
    reasons: merged.reasons,
    familyBlocks: merged.familyBlocks,
    proxyFallback: merged.proxyFallback,
    completed: input.completed,
    updatedAt: input.updatedAt ?? new Date().toISOString()
  };
}

export { summarizeFullPoolPreflightResponses, mergeFullPoolPreflightSummaries };
export type { FullPoolPreflightResponseSummary };

function cursorFor(
  entry: ExactFamilyPreflightSelection,
  selectionStage: ExactFamilyPreflightStage
): ExactFamilyReadOnlyPreflightCursor {
  return {
    version: 1,
    selectionStage,
    stage: entry.stage,
    afterDomain: normalizedDomain(entry.candidate.domain),
    afterId: entry.candidate.id
  };
}

function hasGenericExactRegistrationContract(
  candidate: ExactFamilyReadOnlyPreflightCandidate,
  analysis: Record<string, unknown> | null
) {
  const admission = record(analysis?.admission);
  const registrationProbe = record(analysis?.registrationProbe);
  const scenario = record(candidate.scenario?.schema);
  const draft = record(candidate.draftSchema);
  const storedAdapters = [
    stringValue(admission?.registrationAdapter),
    stringValue(registrationProbe?.registrationAdapter),
    stringValue(scenario?.registrationAdapter),
    stringValue(draft?.registrationAdapter)
  ];
  if (storedAdapters.includes("generic_exact_registration_v1")) return true;
  try {
    return stringValue(record(safeRegistrationProbeSchemaFromAnalysis(candidate.analysis))?.registrationAdapter) === "generic_exact_registration_v1";
  } catch {
    return false;
  }
}

function observedLegacyGenericFamily(
  candidate: ExactFamilyReadOnlyPreflightCandidate,
  analysis: Record<string, unknown> | null
): ExactRegistrationFamily | null {
  const registrationMap = record(analysis?.registrationMap);
  const admission = record(analysis?.admission);
  const observedEngines = [
    ...candidate.discoveryCandidates?.map((entry) => entry.engine) ?? [],
    admission?.engineSource === "discovery" ? stringValue(admission.engine) : null,
    stringValue(analysis?.discoveryEngine),
    stringValue(analysis?.engine),
    stringValue(registrationMap?.engine),
    stringValue(registrationMap?.family)
  ];
  const families = [...new Set(observedEngines
    .map((engine) => legacyObservedEngineFamily(engine))
    .filter((family): family is ExactRegistrationFamily => Boolean(family)))];
  // Disagreeing records must not be resolved by guessing. It is safer to keep
  // those candidates out of even the legacy refresh batch.
  return families.length === 1 ? families[0] : null;
}

function legacyObservedEngineFamily(input: string | null | undefined): ExactRegistrationFamily | null {
  const engine = canonicalEngineId(input);
  if (engine === "wordpress") return "wordpress";
  if (engine === "buddypress" || engine === "wordpress_buddypress") return "buddypress";
  if (engine === "discourse") return "discourse";
  if (engine === "nodebb") return "nodebb";
  if (engine === "elgg") return "elgg";
  if (engine === "phpbb") return "phpbb";
  if (engine === "phpbb2") return "phpbb2";
  if (engine === "smf") return "smf";
  if (engine === "datalife_engine") return "datalife_engine";
  if (engine === "xenforo") return "xenforo";
  return null;
}

function hasMissingLearningPreflight(analysisInput: unknown) {
  return !record(record(analysisInput)?.learningPreflight);
}

/**
 * Older family blocks were shared from a failing sibling domain before exact
 * family adapters existed. A newly compiled exact adapter may re-observe the
 * current candidate with GET-only navigation, but never overrides a block
 * produced by that candidate itself or an unclassified family block.
 */
function canRefreshExactFamilyAfterForeignFamilyBlock(
  candidate: ExactFamilyReadOnlyPreflightCandidate,
  now: Date
) {
  const familyPreflight = record(record(candidate.analysis)?.familyPreflight);
  if (familyPreflight?.status !== "blocked" || familyPreflight.reasonCode !== "preflight_terminal") return false;
  const expiresAt = typeof familyPreflight.expiresAt === "string" ? new Date(familyPreflight.expiresAt) : null;
  if (!expiresAt || Number.isNaN(expiresAt.getTime()) || expiresAt <= now) return false;
  const sourceDomains = Array.isArray(familyPreflight.sourceDomains)
    ? familyPreflight.sourceDomains
      .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
      .map(normalizedDomain)
    : [];
  return sourceDomains.length > 0 && !sourceDomains.includes(normalizedDomain(candidate.domain));
}

function compareCursor(left: ExactFamilyReadOnlyPreflightCursor, right: ExactFamilyReadOnlyPreflightCursor) {
  return left.stage - right.stage ||
    left.afterDomain.localeCompare(right.afterDomain) ||
    left.afterId.localeCompare(right.afterId);
}

function familyCounts(entries: ExactFamilyPreflightSelection[]) {
  const counts = emptyExactFamilyCounts();
  for (const entry of entries) counts[entry.family] += 1;
  return counts;
}

function emptyExactFamilyCounts(): Record<ExactRegistrationFamily, number> {
  return Object.fromEntries(EXACT_REGISTRATION_FAMILIES.map((family) => [family, 0])) as Record<ExactRegistrationFamily, number>;
}

function exactFamilyFromRegistrationAdapter(adapter: string | null): ExactRegistrationFamily | null {
  if (!adapter) return null;
  if (adapter === "wordpress_standard_password_reset_v1") return "wordpress";
  if (adapter === "wordpress_buddypress_standard_v1") return "buddypress";
  if (adapter === "discourse_standard_signup_v1") return "discourse";
  if (adapter === "nodebb_standard_registration_v1") return "nodebb";
  if (adapter === "elgg_standard_registration_v1") return "elgg";
  if (adapter.startsWith("phpbb3_")) return "phpbb";
  if (adapter.startsWith("phpbb2_")) return "phpbb2";
  if (adapter.startsWith("smf_")) return "smf";
  if (adapter.startsWith("dle_")) return "datalife_engine";
  if (adapter.startsWith("xenforo_")) return "xenforo";
  return null;
}

function safeRegistrationProbeSchemaFromAnalysis(analysisInput: unknown) {
  try {
    return buildRegistrationProbeSchemaFromAnalysis(analysisInput);
  } catch {
    return null;
  }
}

function stageCounts(entries: ExactFamilyPreflightSelection[]) {
  const counts: Record<string, number> = {};
  for (const entry of entries) counts[String(entry.stage)] = (counts[String(entry.stage)] ?? 0) + 1;
  return counts;
}

function exactTrue(input: string | undefined) {
  return input?.trim().toLowerCase() === "true";
}

function readSelectionStage(raw: string | undefined): ExactFamilyPreflightStage {
  const value = raw?.trim().toLowerCase();
  if (!value || value === "all") return "all";
  const stage = Number(value);
  if (!isStage(stage)) throw new Error("EXACT_FAMILY_PREFLIGHT_STAGE must be all or an integer from 1 to 4");
  return stage;
}

function isStage(value: unknown): value is Exclude<ExactFamilyPreflightStage, "all"> {
  return Number.isInteger(value) && Number(value) >= 1 && Number(value) <= 4;
}

function readInteger(raw: string | undefined, fallback: number, min: number, max: number, name: string) {
  const value = raw === undefined || raw.trim() === "" ? fallback : Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer from ${min} to ${max}`);
  return value;
}

function normalizedDomain(input: string) {
  return normalizeDomain(input) || input.trim().toLowerCase().replace(/^www\./, "");
}

function canonicalDomainPriority(input: string) {
  return input.trim().toLowerCase().startsWith("www.") ? 1 : 0;
}

function nonEmpty(input: string | undefined) {
  const value = input?.trim();
  return value || undefined;
}

function record(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}

function stringValue(input: unknown) {
  return typeof input === "string" && input.trim() ? input.trim() : null;
}
