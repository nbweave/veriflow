import { normalizeDomain } from "@veriflow/shared";
import type { DiscourseStandardRegistrationContract } from "./site-intake-analysis";
import { sprint500PersistedOnlyPublicProfileRelaxation } from "./sprint500-persisted-registration-policy";

const DISCOURSE_KIND = "discourse_standard_signup_v1";
const MAX_OBSERVATION_AGE_MS = 5 * 60_000;

export interface DiscourseContractBackfillCandidate {
  id: string;
  domain: string;
  url: string;
  status: string;
  analysis: unknown;
  updatedAt: Date;
}

export interface DiscourseContractBackfillPreparation {
  candidateId: string;
  domain: string;
  candidateUrl: string;
  registrationUrl: string;
  analysis: Record<string, unknown>;
  updatedAt: Date;
}

/** Facts collected by a GET-only browser observer; no form interaction occurs. */
export interface DiscourseRegistrationObservation {
  observedUrl: string;
  observedAt: string;
  formCount: number;
  emailCount: number;
  usernameCount: number;
  passwordCount: number;
  submitCount: number;
  captchaOrBotDetected: boolean;
  /** Exact same-origin profile URL requested by the GET-only observer. */
  publicProfileExampleUrl: string | null;
  /** Final URL after the observer GETs the exact requested public profile. */
  publicProfileFinalUrl: string | null;
  /** HTTP status from that profile GET. */
  publicProfileHttpStatus: number | null;
}

export type DiscourseContractBackfillSkipReason = "no_form" | "captcha_bot" | "redirect_non_signup" | "profile_missing" | "invalid";

export type DiscourseContractBackfillPreparationResult =
  | { preparation: DiscourseContractBackfillPreparation; reason: null }
  | { preparation: null; reason: "invalid" };

export interface DiscourseContractBackfillState {
  version: 1;
  cursor: string;
  processedCandidates: number;
  observedCandidates: number;
  persistedContracts: number;
  skipped: Record<DiscourseContractBackfillSkipReason, number>;
  errors: number;
  completed: boolean;
  updatedAt: string;
}

export interface DiscourseContractBackfillPlan {
  eligible: number;
  remainingEligible: number;
  planned: DiscourseContractBackfillPreparation[];
  nextCursor: string | null;
  completeAfterPlan: boolean;
}

/** Plans only already-classified Discourse preparations, never raw imports. */
export function planDiscourseContractBackfill(
  candidates: DiscourseContractBackfillCandidate[],
  options: { cursor?: string; maxCandidates: number; allowTestingStatus?: boolean }
): DiscourseContractBackfillPlan {
  const eligible = candidates
    .map((candidate) => classifyDiscourseContractBackfillCandidate(candidate, {
      allowTestingStatus: options.allowTestingStatus
    }).preparation)
    .filter((entry): entry is DiscourseContractBackfillPreparation => Boolean(entry))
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

export function prepareDiscourseContractBackfillCandidate(
  candidate: DiscourseContractBackfillCandidate,
  options: { allowTestingStatus?: boolean } = {}
): DiscourseContractBackfillPreparation | null {
  return classifyDiscourseContractBackfillCandidate(candidate, options).preparation;
}

export function classifyDiscourseContractBackfillCandidate(
  candidate: DiscourseContractBackfillCandidate,
  options: { allowTestingStatus?: boolean } = {}
): DiscourseContractBackfillPreparationResult {
  if (candidate.status !== "added" && !(options.allowTestingStatus === true && candidate.status === "testing")) {
    return { preparation: null, reason: "invalid" };
  }
  const analysis = record(candidate.analysis);
  const map = record(analysis?.registrationMap);
  if (!analysis || !map || record(map.extendedRegistration)?.kind === DISCOURSE_KIND || record(analysis.registrationProbe)) return { preparation: null, reason: "invalid" };
  const registrationUrl = sameHostSignupUrl(stringValue(map.registrationUrl), candidate.url);
  if (!registrationUrl || !hasDiscourseMarker(analysis, map)) return { preparation: null, reason: "invalid" };
  return { reason: null, preparation: {
      candidateId: candidate.id,
      domain: normalizeDomain(candidate.domain),
      candidateUrl: candidate.url,
      registrationUrl,
      analysis,
      updatedAt: candidate.updatedAt
    } };
}

/** Converts a complete fresh observation into the existing strict typed contract. */
export function buildDiscourseStandardRegistrationContract(
  preparation: Pick<DiscourseContractBackfillPreparation, "registrationUrl">,
  observation: DiscourseRegistrationObservation,
  now = new Date(),
  options: { requirePublicProfile?: boolean } = {}
): DiscourseStandardRegistrationContract | null {
  return classifyDiscourseStandardRegistrationObservation(preparation, observation, now, options).contract;
}

export function classifyDiscourseStandardRegistrationObservation(
  preparation: Pick<DiscourseContractBackfillPreparation, "registrationUrl">,
  observation: DiscourseRegistrationObservation,
  now = new Date(),
  options: { requirePublicProfile?: boolean } = {}
): { contract: DiscourseStandardRegistrationContract | null; reason: DiscourseContractBackfillSkipReason | null } {
  const requirePublicProfile = options.requirePublicProfile !== false;
  const observedAt = recentIso(observation.observedAt, now);
  if (!observedAt) return { contract: null, reason: "invalid" };
  if (observation.captchaOrBotDetected) return { contract: null, reason: "captcha_bot" };
  if (observation.formCount !== 1 || observation.emailCount !== 1 || observation.usernameCount !== 1 ||
    observation.passwordCount !== 1 || observation.submitCount !== 1) return { contract: null, reason: "no_form" };
  const registration = exactUrl(preparation.registrationUrl);
  const observed = exactUrl(observation.observedUrl);
  const requestedProfile = exactUrl(observation.publicProfileExampleUrl);
  const finalProfile = exactUrl(observation.publicProfileFinalUrl);
  if (!registration || !observed || !sameUrl(registration, observed)) return { contract: null, reason: "redirect_non_signup" };
  if (requirePublicProfile && (!requestedProfile || !finalProfile || !isSuccessfulStatus(observation.publicProfileHttpStatus))) return { contract: null, reason: "profile_missing" };
  if (requirePublicProfile && (requestedProfile?.origin !== registration.origin || finalProfile?.origin !== registration.origin)) return { contract: null, reason: "profile_missing" };
  const prefix = applicationPrefix(registration.pathname);
  if (prefix === null) return { contract: null, reason: "redirect_non_signup" };
  const publicProfile = requestedProfile && finalProfile &&
    requestedProfile.origin === registration.origin &&
    finalProfile.origin === registration.origin &&
    isPublicProfilePath(requestedProfile.pathname, prefix) &&
    !requestedProfile.search &&
    isPublicProfilePath(finalProfile.pathname, prefix) &&
    !finalProfile.search &&
    sameCanonicalProfileUrl(requestedProfile, finalProfile)
    ? canonicalProfileUrl(finalProfile)
    : null;
  if (requirePublicProfile && !publicProfile) return { contract: null, reason: "profile_missing" };
  return { reason: null, contract: {
    kind: DISCOURSE_KIND,
    signupApiUrl: new URL(route(prefix, "/u"), registration.origin).toString(),
    profilePreferencesUrl: new URL(route(prefix, "/my/preferences/profile"), registration.origin).toString(),
    publicProfileExampleUrl: publicProfile,
    ...(requirePublicProfile ? {} : { publicProfileRequired: false as const }),
    formSelector: "form#new-account",
    emailSelector: "input#new-account-email",
    usernameSelector: "input#new-account-username",
    passwordSelector: "input#new-account-password",
    submitSelector: "button#create-account"
  } };
}

export function advanceDiscourseContractBackfillState(input: {
  previous: DiscourseContractBackfillState | null;
  cursor: string;
  processed: number;
  observed: number;
  persisted: number;
  skipped: Partial<Record<DiscourseContractBackfillSkipReason, number>>;
  errors: number;
  completed: boolean;
  updatedAt?: string;
}): DiscourseContractBackfillState {
  const reasons: DiscourseContractBackfillState["skipped"] = { no_form: 0, captcha_bot: 0, redirect_non_signup: 0, profile_missing: 0, invalid: 0 };
  for (const source of [input.previous?.skipped, input.skipped]) {
    for (const reason of Object.keys(reasons) as DiscourseContractBackfillSkipReason[]) reasons[reason] += nonNegative(source?.[reason]);
  }
  return {
    version: 1,
    cursor: input.cursor,
    processedCandidates: (input.previous?.processedCandidates ?? 0) + input.processed,
    observedCandidates: (input.previous?.observedCandidates ?? 0) + input.observed,
    persistedContracts: (input.previous?.persistedContracts ?? 0) + input.persisted,
    skipped: reasons,
    errors: (input.previous?.errors ?? 0) + input.errors,
    completed: input.completed,
    updatedAt: input.updatedAt ?? new Date().toISOString()
  };
}

/** Adds only the facts required by exactDiscourseRegistrationFamilyContract. */
export function mergeDiscourseStandardRegistrationContract(
  analysis: Record<string, unknown>,
  contract: DiscourseStandardRegistrationContract
) {
  const map = record(analysis.registrationMap);
  if (!map || record(map.extendedRegistration)?.kind) return null;
  const evidence = [
    "form id=new-account",
    "discourse standard signup form observed",
    `discourse signup api=${contract.signupApiUrl}`,
    ...(contract.publicProfileExampleUrl
      ? [`discourse public profile=${contract.publicProfileExampleUrl}`]
      : ["public profile proof not required for Sprint 500 persisted placement"])
  ];
  return {
    ...analysis,
    ...(contract.publicProfileRequired === false
      ? { sprint500PersistedOnlyRegistration: sprint500PersistedOnlyPublicProfileRelaxation() }
      : {}),
    registrationMap: {
      ...map,
      registrationUrl: contract.signupApiUrl.replace(/\/u$/, "/signup"),
      fields: {
        ...record(map.fields),
        email: { selector: contract.emailSelector, source: "detected" },
        username: { selector: contract.usernameSelector, source: "detected" },
        password: { selector: contract.passwordSelector, source: "detected" }
      },
      submit: { selector: contract.submitSelector, evidence },
      discoveredEntryLinks: dedupeEntries([
        ...array(map.discoveredEntryLinks),
        ...(contract.publicProfileExampleUrl
          ? [{ url: contract.publicProfileExampleUrl, evidence: "discourse public profile surface observed" }]
          : [])
      ]),
      extendedRegistration: contract
    }
  };
}

function hasDiscourseMarker(analysis: Record<string, unknown>, map: Record<string, unknown>) {
  const admission = record(analysis.admission);
  return [
    analysis.pageTitle,
    analysis.discoveryEngine,
    analysis.engine,
    analysis.platform,
    admission?.engine,
    admission?.family,
    map.engine,
    map.family,
    map.entryUrl,
    map.registrationUrl
  ]
    .filter((value): value is string => typeof value === "string")
    .join("\n").toLowerCase().includes("discourse");
}

function sameHostSignupUrl(input: string | null, candidateUrl: string) {
  const registration = exactUrl(input);
  const candidate = exactUrl(candidateUrl);
  if (!registration || !candidate || normalizeDomain(registration.hostname) !== normalizeDomain(candidate.hostname)) return null;
  if (!registration.search && !registration.hash && applicationPrefix(registration.pathname) !== null) return registration.toString();
  // Imported Discourse rows commonly use a public topic as the candidate's
  // current entry.  A root-relative `/signup` is still same-origin and is only
  // a GET observation target; the observer must prove the exact SPA form
  // before any typed contract is written.  Custom subdirectory deployments
  // are not guessed here and remain ineligible unless intake already stored
  // their explicit `/prefix/signup` route.
  return new URL("/signup", candidate.origin).toString();
}

function applicationPrefix(pathname: string) {
  const path = canonicalPath(pathname);
  if (!/\/signup$/i.test(path)) return null;
  const prefix = path.slice(0, -"/signup".length);
  return prefix || "/";
}
function route(prefix: string, suffix: string) { return `${prefix === "/" ? "" : prefix}${suffix}`; }
function isPublicProfilePath(pathname: string, prefix: string) {
  const escaped = prefix === "/" ? "" : prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escaped}/u/[a-z0-9][a-z0-9._-]{0,59}/summary$`, "i").test(canonicalPath(pathname));
}
function exactUrl(input: string | null) {
  if (!input) return null;
  try { const url = new URL(input); return ["http:", "https:"].includes(url.protocol) && url.hostname && !url.username && !url.password && !url.hash ? url : null; } catch { return null; }
}
function sameUrl(left: URL, right: URL) { return left.protocol === right.protocol && left.host === right.host && left.pathname === right.pathname && left.search === right.search; }
function sameCanonicalProfileUrl(left: URL, right: URL) { return left.protocol === right.protocol && left.host === right.host && canonicalPath(left.pathname) === canonicalPath(right.pathname) && left.search === right.search; }
function canonicalProfileUrl(input: URL) { const url = new URL(input.toString()); url.pathname = canonicalPath(url.pathname); url.hash = ""; return url.toString(); }
function canonicalPath(input: string) { const path = `/${input.split("/").filter(Boolean).join("/")}`; return path === "/" ? path : path.replace(/\/+$/, ""); }
function isSuccessfulStatus(status: number | null) { return typeof status === "number" && status >= 200 && status < 300; }
function recentIso(input: string, now: Date) { const value = new Date(input); const age = now.getTime() - value.getTime(); return Number.isFinite(value.getTime()) && age >= 0 && age <= MAX_OBSERVATION_AGE_MS ? value : null; }
function record(input: unknown): Record<string, unknown> | null { return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null; }
function stringValue(input: unknown) { return typeof input === "string" && input.trim() ? input.trim() : null; }
function array(input: unknown) { return Array.isArray(input) ? input : []; }
function dedupeEntries(entries: unknown[]) { const seen = new Set<string>(); return entries.filter((entry) => { const url = stringValue(record(entry)?.url); if (!url || seen.has(url)) return false; seen.add(url); return true; }); }
function nonNegative(input: unknown) { return Number.isInteger(input) && Number(input) >= 0 ? Number(input) : 0; }
