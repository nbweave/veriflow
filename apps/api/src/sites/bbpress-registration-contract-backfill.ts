import { normalizeDomain } from "@veriflow/shared";
import { sprint500PersistedOnlyPublicProfileRelaxation } from "./sprint500-persisted-registration-policy";

const MAX_OBSERVATION_AGE_MS = 5 * 60_000;

export type BbpressContractBackfillSkipReason =
  | "invalid"
  | "redirect_not_registration"
  | "no_exact_form"
  | "captcha_or_bot"
  | "unsupported_required_control"
  | "public_profile_missing"
  | "public_profile_not_public";

export interface BbpressContractBackfillCandidate {
  id: string;
  domain: string;
  url: string;
  status: string;
  analysis: unknown;
  updatedAt: Date;
}

export interface BbpressContractBackfillPreparation {
  candidateId: string;
  domain: string;
  candidateUrl: string;
  registrationUrl: string;
  publicProfileExampleUrl: string | null;
  analysis: Record<string, unknown>;
  updatedAt: Date;
}

/** Immutable facts from anonymous browser document GETs only. */
export interface BbpressRegistrationObservation {
  observedUrl: string;
  observedAt: string;
  formCount: number;
  formActionUrl: string | null;
  usernameCount: number;
  emailCount: number;
  submitCount: number;
  passwordCount: number;
  unsupportedVisibleClipAount: number;
  captchaOrBotDetected: boolean;
  publicProfileExampleUrl: string | null;
  publicProfileFinalUrl: string | null;
  publicProfileHttpStatus: number | null;
  publicProfileMarkerDetected: boolean;
}

export interface BbpressStockRegistrationContract {
  version: 1;
  kind: "bbpress_wordpress_stock_registration_v1";
  registrationUrl: string;
  observedUrl: string;
  observedAt: string;
  formSelector: "form#registerform[name='registerform']";
  usernameSelector: "input#user_login[name='user_login']";
  emailSelector: "input#user_email[name='user_email']";
  submitSelector: "input#wp-submit[name='wp-submit'][type='submit']";
  publicProfileExampleUrl: string | null;
  publicProfileRequired?: false;
}

export interface BbpressContractBackfillState {
  version: 1;
  cursor: string;
  processedCandidates: number;
  observedCandidates: number;
  persistedContracts: number;
  skipped: Record<BbpressContractBackfillSkipReason, number>;
  errors: number;
  completed: boolean;
  updatedAt: string;
}

export interface BbpressContractBackfillPlan {
  eligible: number;
  remainingEligible: number;
  planned: BbpressContractBackfillPreparation[];
  nextCursor: string | null;
  completeAfterPlan: boolean;
}

/** Cursor only exact bbPress preparations, never the raw imported rows. */
export function planBbpressContractBackfill(
  candidates: BbpressContractBackfillCandidate[],
  options: { cursor?: string; maxCandidates: number; allowTestingStatus?: boolean }
): BbpressContractBackfillPlan {
  const eligible = candidates
    .map((candidate) => prepareBbpressContractBackfillCandidate(candidate, {
      allowTestingStatus: options.allowTestingStatus
    }))
    .filter((value): value is BbpressContractBackfillPreparation => Boolean(value))
    .sort((left, right) => left.candidateId.localeCompare(right.candidateId));
  const remaining = eligible.filter((entry) => !options.cursor || entry.candidateId > options.cursor);
  const planned = remaining.slice(0, options.maxCandidates);
  return {
    eligible: eligible.length,
    remainingEligible: remaining.length,
    planned,
    nextCursor: planned.at(-1)?.candidateId ?? options.cursor ?? null,
    completeAfterPlan: planned.length === remaining.length
  };
}

/**
 * This determines only whether the candidate can be anonymously observed.
 * It is intentionally not execution eligibility: no exact registration
 * adapter is attached by this isolated bbPress backfill.
 */
export function prepareBbpressContractBackfillCandidate(
  candidate: BbpressContractBackfillCandidate,
  options: { allowTestingStatus?: boolean } = {}
): BbpressContractBackfillPreparation | null {
  if (candidate.status !== "added" && !(options.allowTestingStatus === true && candidate.status === "testing")) return null;
  const analysis = record(candidate.analysis);
  const map = record(analysis?.registrationMap);
  if (!analysis || !map || record(analysis.registrationProbe) || record(map.bbpressRegistration)) return null;
  if (!hasBbpressFamilyMarker(analysis, map, candidate.url)) return null;
  const registrationUrl = stockRegistrationUrl(stringValue(map.registrationUrl), candidate.url);
  if (!registrationUrl) return null;
  return {
    candidateId: candidate.id,
    domain: normalizedDomain(candidate.domain),
    candidateUrl: candidate.url,
    registrationUrl,
    publicProfileExampleUrl: publicProfileExample(analysis, map, candidate.url),
    analysis,
    updatedAt: candidate.updatedAt
  };
}

export function classifyBbpressRegistrationObservation(
  preparation: Pick<BbpressContractBackfillPreparation, "registrationUrl" | "publicProfileExampleUrl">,
  observation: BbpressRegistrationObservation,
  now = new Date(),
  options: { requirePublicProfile?: boolean } = {}
): { contract: BbpressStockRegistrationContract | null; reason: BbpressContractBackfillSkipReason | null } {
  const requirePublicProfile = options.requirePublicProfile !== false;
  if (!recentIso(observation.observedAt, now)) return { contract: null, reason: "invalid" };
  if (!sameUrl(preparation.registrationUrl, observation.observedUrl)) return { contract: null, reason: "redirect_not_registration" };
  if (observation.captchaOrBotDetected) return { contract: null, reason: "captcha_or_bot" };
  if (observation.unsupportedVisibleClipAount !== 0) return { contract: null, reason: "unsupported_required_control" };
  if (
    observation.formCount !== 1 ||
    !sameUrl(preparation.registrationUrl, observation.formActionUrl) ||
    observation.usernameCount !== 1 || observation.emailCount !== 1 || observation.passwordCount !== 0 || observation.submitCount !== 1
  ) return { contract: null, reason: "no_exact_form" };
  const profile = exactPublicBbpressProfile(preparation.registrationUrl, preparation.publicProfileExampleUrl, observation);
  if (requirePublicProfile && !profile) return { contract: null, reason: "public_profile_missing" };
  if (requirePublicProfile && (!observation.publicProfileMarkerDetected || !isSuccessfulStatus(observation.publicProfileHttpStatus))) return { contract: null, reason: "public_profile_not_public" };
  return {
    reason: null,
    contract: {
      version: 1,
      kind: "bbpress_wordpress_stock_registration_v1",
      registrationUrl: canonicalUrl(preparation.registrationUrl),
      observedUrl: canonicalUrl(observation.observedUrl),
      observedAt: observation.observedAt,
      formSelector: "form#registerform[name='registerform']",
      usernameSelector: "input#user_login[name='user_login']",
      emailSelector: "input#user_email[name='user_email']",
      submitSelector: "input#wp-submit[name='wp-submit'][type='submit']",
      publicProfileExampleUrl: profile,
      ...(requirePublicProfile ? {} : { publicProfileRequired: false as const })
    }
  };
}

export function buildBbpressStockRegistrationContract(
  preparation: Pick<BbpressContractBackfillPreparation, "registrationUrl" | "publicProfileExampleUrl">,
  observation: BbpressRegistrationObservation,
  now = new Date(),
  options: { requirePublicProfile?: boolean } = {}
) {
  return classifyBbpressRegistrationObservation(preparation, observation, now, options).contract;
}

/**
 * The contract is intentionally kept under `bbpressRegistration` instead of
 * WordPress `extendedRegistration`: it records a real registration/profile
 * pairing but cannot silently make generic WordPress execution runnable.
 */
export function mergeBbpressStockRegistrationContract(analysis: Record<string, unknown>, contract: BbpressStockRegistrationContract) {
  const map = record(analysis.registrationMap);
  if (!map || record(map.bbpressRegistration) || record(analysis.registrationProbe)) return null;
  return {
    ...analysis,
    ...(contract.publicProfileRequired === false
      ? { sprint500PersistedOnlyRegistration: sprint500PersistedOnlyPublicProfileRelaxation(contract.observedAt) }
      : {}),
    capabilities: {
      ...(record(analysis.capabilities) ?? {}),
      registrationFormDetected: true,
      captchaDetected: false,
      botChallengeDetected: false,
      unsupportedRequiredFieldDetected: false,
      profileUrlDetected: contract.publicProfileRequired === false
        ? Boolean(record(analysis.capabilities)?.profileUrlDetected)
        : true
    },
    registrationMap: {
      ...map,
      mode: "registration",
      registrationUrl: contract.registrationUrl,
      fields: {
        ...(record(map.fields) ?? {}),
        username: detectedField(contract.usernameSelector, "username"),
        email: detectedField(contract.emailSelector, "email")
      },
      submit: {
        selector: contract.submitSelector,
        evidence: ["bbPress WordPress stock registration form observed by anonymous GET only"]
      },
      discoveredEntryLinks: dedupeEntries([
        ...array(map.discoveredEntryLinks),
        ...(contract.publicProfileExampleUrl
          ? [{ url: contract.publicProfileExampleUrl, evidence: "GET-only public bbPress forum profile observed" }]
          : [])
      ]),
      ...(contract.publicProfileRequired === false
        ? { publicProfileRequired: false, publicProfileEvidence: "not_required_for_persisted_placement" }
        : {}),
      bbpressRegistration: contract
    }
  };
}

export function advanceBbpressContractBackfillState(input: {
  previous: BbpressContractBackfillState | null;
  cursor: string;
  processed: number;
  observed: number;
  persisted: number;
  skipped: Partial<Record<BbpressContractBackfillSkipReason, number>>;
  errors: number;
  completed: boolean;
  updatedAt?: string;
}): BbpressContractBackfillState {
  const skipped = emptySkips();
  for (const source of [input.previous?.skipped, input.skipped]) {
    for (const reason of Object.keys(skipped) as BbpressContractBackfillSkipReason[]) skipped[reason] += nonNegative(source?.[reason]);
  }
  return {
    version: 1,
    cursor: input.cursor,
    processedCandidates: (input.previous?.processedCandidates ?? 0) + input.processed,
    observedCandidates: (input.previous?.observedCandidates ?? 0) + input.observed,
    persistedContracts: (input.previous?.persistedContracts ?? 0) + input.persisted,
    skipped,
    errors: (input.previous?.errors ?? 0) + input.errors,
    completed: input.completed,
    updatedAt: input.updatedAt ?? new Date().toISOString()
  };
}

export function bbpressSkipReasons(): Record<BbpressContractBackfillSkipReason, number> { return emptySkips(); }

function hasBbpressFamilyMarker(analysis: Record<string, unknown>, map: Record<string, unknown>, candidateUrl: string) {
  const census = record(analysis.publicSurfaceCensus);
  const admission = record(analysis.admission);
  const evidence = [
    analysis.pageTitle, analysis.platform, analysis.engine, analysis.discoveryEngine,
    census?.family, census?.fingerprint, admission?.engine, admission?.family,
    map.entryUrl, map.registrationUrl, ...array(map.discoveredEntryLinks).map(record).map((entry) => stringValue(entry?.url)), candidateUrl
  ].filter((value): value is string => typeof value === "string").join("\n").toLowerCase();
  return /\bbbpress\b|wordpress_bbpress|\/forums\/users\//.test(evidence) && /\bwordpress\b|wp-(?:content|includes|login)\.php|\/forums\/users\//.test(evidence);
}

function stockRegistrationUrl(mappedInput: string | null, candidateInput: string) {
  const candidate = publicUrl(candidateInput);
  const mapped = publicUrl(mappedInput);
  if (!candidate) return null;
  if (mapped && mapped.origin === candidate.origin && isStockRegistrationRoute(mapped)) return mapped.toString();
  return new URL("/wp-login.php?action=register", candidate.origin).toString();
}

function publicProfileExample(analysis: Record<string, unknown>, map: Record<string, unknown>, candidateInput: string) {
  const candidate = publicUrl(candidateInput);
  const workbook = record(analysis.workbookInstructionEvidence);
  if (!candidate) return null;
  const entries = [
    candidateInput,
    ...array(map.discoveredEntryLinks).map(record).map((entry) => stringValue(entry?.url)),
    ...array(workbook?.publicUrlExamples).map(stringValue)
  ];
  return entries.map(publicUrl).find((url): url is URL => url !== null && url.origin === candidate.origin && isExactBbpressProfile(url))?.toString() ?? null;
}

function exactPublicBbpressProfile(registrationInput: string, expectedInput: string | null, observation: BbpressRegistrationObservation) {
  const registration = publicUrl(registrationInput);
  const expected = publicUrl(expectedInput);
  const final = publicUrl(observation.publicProfileFinalUrl);
  if (!registration || !expected || !final || registration.origin !== expected.origin || expected.origin !== final.origin || !sameUrl(expected.toString(), final.toString()) || !isExactBbpressProfile(final)) return null;
  return final.toString();
}

function isStockRegistrationRoute(url: URL) { return /\/wp-login\.php$/i.test(url.pathname) && [...url.searchParams.entries()].length === 1 && url.searchParams.get("action")?.toLowerCase() === "register"; }
function isExactBbpressProfile(url: URL) { return !url.search && !url.hash && /\/forums\/users\/[a-z0-9][a-z0-9._-]{0,59}\/?$/i.test(url.pathname); }
function sameUrl(left: string | null, right: string | null) { const a = publicUrl(left), b = publicUrl(right); return Boolean(a && b && a.protocol === b.protocol && a.host === b.host && a.pathname === b.pathname && a.search === b.search && !b.hash); }
function canonicalUrl(input: string) { const url = new URL(input); url.hash = ""; return url.toString(); }
function isSuccessfulStatus(value: number | null) { return typeof value === "number" && value >= 200 && value < 300; }
function recentIso(input: string, now: Date) { const value = new Date(input); const age = now.getTime() - value.getTime(); return Number.isFinite(value.getTime()) && age >= 0 && age <= MAX_OBSERVATION_AGE_MS ? value : null; }
function detectedField(selector: string, kind: string) { return { selector, kind, required: true, source: "detected" }; }
function dedupeEntries(entries: unknown[]) { const seen = new Set<string>(); return entries.filter((entry) => { const url = stringValue(record(entry)?.url); if (!url || seen.has(url)) return false; seen.add(url); return true; }); }
function emptySkips(): Record<BbpressContractBackfillSkipReason, number> { return { invalid: 0, redirect_not_registration: 0, no_exact_form: 0, captcha_or_bot: 0, unsupported_required_control: 0, public_profile_missing: 0, public_profile_not_public: 0 }; }
function normalizedDomain(input: string) { return normalizeDomain(input) || input.trim().toLowerCase().replace(/^www\./, ""); }
function publicUrl(input: string | null | undefined) { try { const url = input ? new URL(input) : null; return url && ["http:", "https:"].includes(url.protocol) && url.hostname && !url.username && !url.password && !url.hash ? url : null; } catch { return null; } }
function record(input: unknown): Record<string, unknown> | null { return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null; }
function array(input: unknown) { return Array.isArray(input) ? input : []; }
function stringValue(input: unknown) { return typeof input === "string" && input.trim() ? input.trim() : null; }
function nonNegative(input: unknown) { return Number.isInteger(input) && Number(input) >= 0 ? Number(input) : 0; }
