import { normalizeDomain } from "@veriflow/shared";
import { sprint500PersistedOnlyPublicProfileRelaxation } from "./sprint500-persisted-registration-policy";

const CONTRACT_KIND = "ossn_socialengine_browser_registration_v1";
const MAX_OBSERVATION_AGE_MS = 5 * 60_000;

/** SocialEngine is deliberately limited to SocialPortalA: the only compiled adapter. */
export type OssnSocialEngineFamily = "ossn" | "socialportala_socialengine";

export interface OssnSocialEngineContractBackfillCandidate {
  id: string;
  domain: string;
  url: string;
  status: string;
  analysis: unknown;
  updatedAt: Date;
}

export interface OssnSocialEngineContractBackfillPreparation {
  candidateId: string;
  family: OssnSocialEngineFamily;
  domain: string;
  candidateUrl: string;
  registrationUrl: string;
  publicProfileExampleUrl: string | null;
  analysis: Record<string, unknown>;
  updatedAt: Date;
}

export type OssnSocialEngineContractBackfillSkipReason =
  | "invalid"
  | "stale_observation"
  | "redirect_non_registration"
  | "no_exact_form"
  | "captcha_or_bot"
  | "unsupported_required_controls"
  | "public_profile_missing"
  | "public_profile_not_public";

export interface OssnSocialEngineRegistrationObservation {
  family: OssnSocialEngineFamily;
  observedUrl: string;
  observedAt: string;
  formCount: number;
  formMethod: string | null;
  formActionAttribute: string | null;
  formActionUrl: string | null;
  firstNameCount: number;
  lastNameCount: number;
  emailCount: number;
  emailConfirmationCount: number;
  usernameCount: number;
  passwordCount: number;
  passwordConfirmationCount: number;
  birthdateReadonlyCount: number;
  genderMaleCount: number;
  genderFemaleCount: number;
  gdprTermsCount: number;
  timezoneCount: number;
  termsCount: number;
  optionalNameCount: number;
  submitCount: number;
  submitSelector: "#ossn-submit-button" | "button#submit[name='submit']" | null;
  requiredCheckboxCount: number;
  unsupportedRequiredClipAount: number;
  captchaDetected: boolean;
  botChallengeDetected: boolean;
  publicProfileExampleUrl: string | null;
  publicProfileFinalUrl: string | null;
  publicProfileHttpStatus: number | null;
  publicProfileMarkerDetected: boolean;
}

export interface OssnSocialEngineBrowserContract {
  version: 1;
  kind: typeof CONTRACT_KIND;
  family: OssnSocialEngineFamily;
  registrationUrl: string;
  registrationActionUrl: string;
  publicProfileExampleUrl: string | null;
  publicProfileRequired?: false;
  observedAt: string;
}

export interface OssnSocialEngineContractBackfillState {
  version: 1;
  cursor: string;
  processedCandidates: number;
  observedCandidates: number;
  persistedContracts: number;
  skipped: Record<OssnSocialEngineContractBackfillSkipReason, number>;
  errors: number;
  completed: boolean;
  updatedAt: string;
}

export interface OssnSocialEngineContractBackfillPlan {
  eligible: number;
  remainingEligible: number;
  planned: OssnSocialEngineContractBackfillPreparation[];
  nextCursor: string | null;
  completeAfterPlan: boolean;
}

export interface OssnSocialEngineContractBackfillOptions {
  execute: boolean;
  maxCandidates: number;
  concurrency: number;
  timeoutMs: number;
  settleMs: number;
  cursor?: string;
  resetCursor: boolean;
  statePath: string;
}

/** Only named platform markers and the existing exact adapter host are eligible. */
export function prepareOssnSocialEngineContractBackfillCandidate(
  candidate: OssnSocialEngineContractBackfillCandidate,
  options: { allowTestingStatus?: boolean } = {}
): OssnSocialEngineContractBackfillPreparation | null {
  if (candidate.status !== "added" && !(options.allowTestingStatus === true && candidate.status === "testing")) return null;
  const analysis = record(candidate.analysis);
  const map = record(analysis?.registrationMap);
  if (!analysis || !map || map.mode !== "registration" || record(analysis.registrationProbe) || hasStoredContract(map)) return null;
  const family = observedFamily(analysis, map);
  if (!family) return null;
  const candidateUrl = publicUrl(candidate.url);
  if (!candidateUrl) return null;
  if (family === "socialportala_socialengine" && !isSocialPortalA(candidateUrl)) return null;
  const registration = family === "socialportala_socialengine"
    ? new URL("https://social-fixture-a.example/signup")
    : sameHostRegistrationUrl(stringValue(map.registrationUrl), candidateUrl);
  if (!registration || (family === "ossn" && (registration.search || registration.hash))) return null;
  return {
    candidateId: candidate.id,
    family,
    domain: normalizedDomain(candidate.domain),
    candidateUrl: candidate.url,
    registrationUrl: registration.toString(),
    publicProfileExampleUrl: publicProfileExample(analysis, map, candidate.domain, family),
    analysis,
    updatedAt: candidate.updatedAt
  };
}

/** Applies its opaque cursor after typed-family selection, not to raw imports. */
export function planOssnSocialEngineContractBackfill(
  candidates: OssnSocialEngineContractBackfillCandidate[],
  options: { cursor?: string; maxCandidates: number; allowTestingStatus?: boolean }
): OssnSocialEngineContractBackfillPlan {
  const eligible = candidates.map((candidate) => prepareOssnSocialEngineContractBackfillCandidate(candidate, {
      allowTestingStatus: options.allowTestingStatus
    }))
    .filter((entry): entry is OssnSocialEngineContractBackfillPreparation => Boolean(entry))
    .sort((left, right) => left.candidateId.localeCompare(right.candidateId));
  const remaining = eligible.filter((entry) => !options.cursor || entry.candidateId > options.cursor!);
  const planned = remaining.slice(0, options.maxCandidates);
  return { eligible: eligible.length, remainingEligible: remaining.length, planned, nextCursor: planned.at(-1)?.candidateId ?? options.cursor ?? null, completeAfterPlan: planned.length === remaining.length };
}

/** Converts only a current, exact, CAPTCHA-free observation into a typed contract. */
export function classifyOssnSocialEngineRegistrationObservation(
  preparation: Pick<OssnSocialEngineContractBackfillPreparation, "family" | "registrationUrl" | "publicProfileExampleUrl">,
  observation: OssnSocialEngineRegistrationObservation,
  now = new Date(),
  options: { requirePublicProfile?: boolean } = {}
): { contract: OssnSocialEngineBrowserContract | null; reason: OssnSocialEngineContractBackfillSkipReason | null } {
  const requirePublicProfile = options.requirePublicProfile !== false;
  const observedAt = recentIso(observation.observedAt, now);
  if (!observedAt || observation.family !== preparation.family) return { contract: null, reason: "stale_observation" };
  const registration = publicUrl(preparation.registrationUrl);
  const observed = publicUrl(observation.observedUrl);
  if (!registration || !observed || !sameUrl(registration, observed)) return { contract: null, reason: "redirect_non_registration" };
  if (!isExactFamilyForm(preparation.family, registration, observation)) return { contract: null, reason: "no_exact_form" };
  if (observation.captchaDetected || observation.botChallengeDetected) return { contract: null, reason: "captcha_or_bot" };
  if (!hasOnlySupportedRequiredCheckboxes(preparation.family, observation) || observation.unsupportedRequiredClipAount !== 0) {
    return { contract: null, reason: "unsupported_required_controls" };
  }
  const profile = exactPublicProfile(observation.publicProfileExampleUrl, observation.publicProfileFinalUrl, preparation.family);
  if (requirePublicProfile && (!preparation.publicProfileExampleUrl || !profile)) return { contract: null, reason: "public_profile_missing" };
  if (requirePublicProfile && ((observation.publicProfileHttpStatus ?? 599) < 200 || (observation.publicProfileHttpStatus ?? 599) >= 300 || !observation.publicProfileMarkerDetected)) {
    return { contract: null, reason: "public_profile_not_public" };
  }
  return {
    reason: null,
    contract: {
      version: 1,
      kind: CONTRACT_KIND,
      family: preparation.family,
      registrationUrl: registration.toString(),
      registrationActionUrl: observation.formActionUrl!,
      publicProfileExampleUrl: profile?.toString() ?? null,
      ...(requirePublicProfile ? {} : { publicProfileRequired: false as const }),
      observedAt: observedAt.toISOString()
    }
  };
}

/**
 * Writes the exact existing adapter contracts only. It never sets a candidate
 * status, starts registration, or stores CAPTCHA data.
 */
export function mergeOssnSocialEngineBrowserContract(
  analysis: Record<string, unknown>,
  contract: OssnSocialEngineBrowserContract
) {
  const map = record(analysis.registrationMap);
  if (!map || hasStoredContract(map)) return null;
  const fields = contract.family === "ossn"
    ? {
        username: detectedField("input[name='firstname']", "username"),
        email: detectedField("input[name='email']", "email"),
        password: detectedField("input[name='password']", "password")
      }
    : {
        email: detectedField("input[type='email']", "email"),
        password: detectedField("input[name='password']", "password")
      };
  const oldEvidence = evidence(map.submit).filter((entry) => !/^form\s+action=/i.test(entry));
  const nextMap: Record<string, unknown> = {
    ...map,
    mode: "registration",
    registrationUrl: contract.registrationUrl,
    fields: { ...record(map.fields), ...fields },
    submit: contract.family === "ossn"
      ? { selector: "#ossn-submit-button", evidence: unique([...oldEvidence, "form id=ossn-home-signup", `form action=${contract.registrationActionUrl}`]) }
      : { selector: "button#submit[name='submit']", evidence: unique([...oldEvidence, "form id=signup_account_form", "form action=/signup"]) },
    discoveredEntryLinks: uniqueLinks([
      ...array(map.discoveredEntryLinks),
      ...(contract.publicProfileExampleUrl
        ? [{ url: contract.publicProfileExampleUrl, evidence: "browser public profile observed" }]
        : [])
    ]),
    familyBrowserContract: contract,
    ...(contract.publicProfileRequired === false
      ? { publicProfileRequired: false, publicProfileEvidence: "not_required_for_persisted_placement" }
      : {}),
    ...(contract.family === "ossn" ? { extendedRegistration: ossnExtendedContract(contract) } : {})
  };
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
    registrationMap: nextMap
  };
}

export function advanceOssnSocialEngineContractBackfillState(input: {
  previous: OssnSocialEngineContractBackfillState | null;
  cursor: string;
  processed: number;
  observed: number;
  persisted: number;
  skipped: Partial<Record<OssnSocialEngineContractBackfillSkipReason, number>>;
  errors: number;
  completed: boolean;
  updatedAt?: string;
}): OssnSocialEngineContractBackfillState {
  const skipped = emptySkips();
  for (const source of [input.previous?.skipped, input.skipped]) {
    for (const reason of Object.keys(skipped) as OssnSocialEngineContractBackfillSkipReason[]) skipped[reason] += nonNegative(source?.[reason]);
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

export function readOssnSocialEngineContractBackfillOptions(env: NodeJS.ProcessEnv, defaultStatePath: string): OssnSocialEngineContractBackfillOptions {
  return {
    execute: exactTrue(env.OSSN_SOCIALENGINE_CONTRACT_BACKFILL_EXECUTE),
    maxCandidates: integer(env.OSSN_SOCIALENGINE_CONTRACT_BACKFILL_MAX_CANDIDATES, 25, 1, 100, "OSSN_SOCIALENGINE_CONTRACT_BACKFILL_MAX_CANDIDATES"),
    concurrency: integer(env.OSSN_SOCIALENGINE_CONTRACT_BACKFILL_CONCURRENCY, 1, 1, 4, "OSSN_SOCIALENGINE_CONTRACT_BACKFILL_CONCURRENCY"),
    timeoutMs: integer(env.OSSN_SOCIALENGINE_CONTRACT_BACKFILL_TIMEOUT_MS, 12_000, 5_000, 30_000, "OSSN_SOCIALENGINE_CONTRACT_BACKFILL_TIMEOUT_MS"),
    settleMs: integer(env.OSSN_SOCIALENGINE_CONTRACT_BACKFILL_SETTLE_MS, 750, 0, 3_000, "OSSN_SOCIALENGINE_CONTRACT_BACKFILL_SETTLE_MS"),
    cursor: nonEmpty(env.OSSN_SOCIALENGINE_CONTRACT_BACKFILL_CURSOR),
    resetCursor: exactTrue(env.OSSN_SOCIALENGINE_CONTRACT_BACKFILL_RESET_CURSOR),
    statePath: nonEmpty(env.OSSN_SOCIALENGINE_CONTRACT_BACKFILL_STATE_PATH) ?? defaultStatePath
  };
}

function observedFamily(analysis: Record<string, unknown>, map: Record<string, unknown>): OssnSocialEngineFamily | null {
  const admission = record(analysis.admission);
  const values = [analysis.discoveryEngine, analysis.engine, analysis.platform, admission?.engine, admission?.family, map.engine, map.family]
    .map(stringValue).filter((value): value is string => Boolean(value)).map((value) => value.toLowerCase().replace(/[\s-]+/g, "_"));
  const families = new Set<OssnSocialEngineFamily>();
  for (const value of values) {
    if (["ossn", "opensource_social_network", "opensource_socialnetwork"].includes(value)) families.add("ossn");
    if (["socialengine", "social_engine", "engine4"].includes(value)) families.add("socialportala_socialengine");
  }
  return families.size === 1 ? [...families][0] : null;
}

function isExactFamilyForm(family: OssnSocialEngineFamily, registration: URL, observation: OssnSocialEngineRegistrationObservation) {
  const action = publicUrl(observation.formActionUrl);
  if (observation.formCount !== 1 || observation.formMethod !== "post" || !action || action.origin !== registration.origin) return false;
  if (family === "ossn") {
    return !action.search && !action.hash && normalizePath(action.pathname).endsWith("/action/user/register") &&
      observation.firstNameCount === 1 && observation.lastNameCount === 1 && observation.emailCount === 1 &&
      observation.emailConfirmationCount === 1 && observation.usernameCount === 1 && observation.passwordCount === 1 &&
      observation.birthdateReadonlyCount === 1 && observation.genderMaleCount === 1 && observation.genderFemaleCount === 1 &&
      observation.gdprTermsCount <= 1 && observation.submitCount === 1 && observation.submitSelector === "#ossn-submit-button";
  }
  return isSocialPortalA(registration) && registration.pathname === "/signup" && !registration.search && !registration.hash &&
    observation.formActionAttribute === "/signup" && action.toString() === registration.toString() &&
    observation.emailCount === 1 && observation.passwordCount === 1 && observation.passwordConfirmationCount === 1 &&
    observation.usernameCount === 1 && observation.timezoneCount === 1 && observation.termsCount === 1 && observation.optionalNameCount <= 1 &&
    observation.submitCount === 1 && observation.submitSelector === "button#submit[name='submit']";
}

function hasOnlySupportedRequiredCheckboxes(family: OssnSocialEngineFamily, observation: OssnSocialEngineRegistrationObservation) {
  return family === "socialportala_socialengine"
    ? observation.requiredCheckboxCount === 1
    : observation.requiredCheckboxCount <= observation.gdprTermsCount;
}
function ossnExtendedContract(contract: OssnSocialEngineBrowserContract) {
  return {
    kind: "ossn_standard_v1",
    registrationActionUrl: contract.registrationActionUrl,
    formSelector: "form#ossn-home-signup",
    firstNameSelector: "input[name='firstname']",
    lastNameSelector: "input[name='lastname']",
    emailSelector: "input[name='email']",
    emailConfirmationSelector: "input[name='email_re']",
    usernameSelector: "input[name='username']",
    passwordSelector: "input[name='password']",
    birthdateSelector: "input[name='birthdate']",
    genderSelector: "input[name='gender']",
    submitSelector: "#ossn-submit-button"
  };
}
function publicProfileExample(analysis: Record<string, unknown>, map: Record<string, unknown>, domain: string, family: OssnSocialEngineFamily) {
  const workbook = record(analysis.workbookInstructionEvidence);
  const links = [...array(map.discoveredEntryLinks).map(record).map((entry) => stringValue(entry?.url)), ...array(workbook?.publicUrlExamples).map(stringValue)]
    .filter((value): value is string => Boolean(value)).map(publicUrl).filter((url): url is URL => Boolean(url));
  return links.find((url) => normalizedDomain(url.hostname) === normalizedDomain(domain) && isFamilyPublicProfile(url, family))?.toString() ?? null;
}
function exactPublicProfile(requested: string | null, final: string | null, family: OssnSocialEngineFamily) {
  const requestedUrl = publicUrl(requested), finalUrl = publicUrl(final);
  return requestedUrl && finalUrl && requestedUrl.origin === finalUrl.origin && isFamilyPublicProfile(requestedUrl, family) && isFamilyPublicProfile(finalUrl, family) ? finalUrl : null;
}
function isFamilyPublicProfile(url: URL, family: OssnSocialEngineFamily) {
  return family === "ossn"
    ? /^\/(?:[a-z0-9_-]+\/)*u\/[a-z0-9][a-z0-9._-]{0,63}\/?$/i.test(url.pathname)
    : /^\/profile\/[a-z0-9][a-z0-9._-]{0,63}\/?$/i.test(url.pathname);
}
function hasStoredContract(map: Record<string, unknown>) { const contract = record(map.familyBrowserContract); return contract?.kind === CONTRACT_KIND && (contract.family === "ossn" || contract.family === "socialportala_socialengine"); }
function isSocialPortalA(url: URL) { return ["social-fixture-a.example", "social-fixture-a.example"].includes(url.hostname.toLowerCase()); }
function sameHostRegistrationUrl(input: string | null, candidateUrl: URL) { const value = publicUrl(input); return value && normalizedDomain(value.hostname) === normalizedDomain(candidateUrl.hostname) ? value : null; }
function sameUrl(left: URL, right: URL) { return left.protocol === right.protocol && left.host === right.host && left.pathname === right.pathname && left.search === right.search; }
function normalizePath(input: string) { const value = `/${input.split("/").filter(Boolean).join("/")}`; return value === "/" ? "/" : value.replace(/\/$/, ""); }
function detectedField(selector: string, kind: string) { return { selector, kind, required: true, source: "detected" }; }
function evidence(input: unknown) { return array(record(input)?.evidence).map(stringValue).filter((value): value is string => Boolean(value)); }
function unique(values: string[]) { return [...new Set(values)]; }
function uniqueLinks(entries: unknown[]) { const seen = new Set<string>(); return entries.filter((entry) => { const url = stringValue(record(entry)?.url); if (!url || seen.has(url)) return false; seen.add(url); return true; }); }
function emptySkips(): Record<OssnSocialEngineContractBackfillSkipReason, number> { return { invalid: 0, stale_observation: 0, redirect_non_registration: 0, no_exact_form: 0, captcha_or_bot: 0, unsupported_required_controls: 0, public_profile_missing: 0, public_profile_not_public: 0 }; }
function recentIso(input: string, now: Date) { const value = new Date(input), age = now.getTime() - value.getTime(); return Number.isFinite(value.getTime()) && age >= 0 && age <= MAX_OBSERVATION_AGE_MS ? value : null; }
function normalizedDomain(input: string) { return normalizeDomain(input) || input.trim().toLowerCase().replace(/^www\./, ""); }
function publicUrl(input: string | null | undefined) { try { const url = input ? new URL(input) : null; return url && ["http:", "https:"].includes(url.protocol) && url.hostname && !url.username && !url.password && !url.hash ? url : null; } catch { return null; } }
function exactTrue(input: string | undefined) { return input?.trim().toLowerCase() === "true"; }
function integer(input: string | undefined, fallback: number, min: number, max: number, name: string) { const value = input?.trim() ? Number(input) : fallback; if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer from ${min} to ${max}`); return value; }
function nonEmpty(input: string | undefined) { return input?.trim() || undefined; }
function nonNegative(input: unknown) { return Number.isInteger(input) && Number(input) >= 0 ? Number(input) : 0; }
function record(input: unknown): Record<string, unknown> | null { return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null; }
function array(input: unknown) { return Array.isArray(input) ? input : []; }
function stringValue(input: unknown) { return typeof input === "string" && input.trim() ? input.trim() : null; }
