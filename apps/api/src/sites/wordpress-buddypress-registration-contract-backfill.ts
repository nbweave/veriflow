import { normalizeDomain } from "@veriflow/shared";
import type {
  BuddyPressStandardRegistrationContract,
  ExactHcaptchaRegistrationContract,
  WordpressStandardRegistrationContract
} from "./site-intake-analysis";
import { sprint500PersistedOnlyPublicProfileRelaxation } from "./sprint500-persisted-registration-policy";

const CONTRACT_MAX_AGE_MS = 5 * 60_000;

export type WordpressBuddyPressFamily = "wordpress" | "buddypress";
export type WordpressBuddyPressContractBackfillSkipReason =
  | "invalid"
  | "redirect_not_registration"
  | "no_exact_form"
  | "captcha_or_bot"
  | "unsupported_required_control"
  | "public_profile_missing"
  | "public_profile_not_public";

export interface WordpressBuddyPressContractBackfillCandidate {
  id: string;
  domain: string;
  url: string;
  status: string;
  analysis: unknown;
  updatedAt: Date;
}

export interface WordpressBuddyPressContractBackfillPreparation {
  candidateId: string;
  domain: string;
  candidateUrl: string;
  registrationUrl: string;
  family: WordpressBuddyPressFamily;
  publicProfileExampleUrl: string | null;
  analysis: Record<string, unknown>;
  updatedAt: Date;
}

/** Immutable facts from anonymous GET navigation only. */
export interface WordpressBuddyPressRegistrationObservation {
  family: WordpressBuddyPressFamily;
  observedUrl: string;
  observedAt: string;
  formCount: number;
  formActionUrl: string | null;
  usernameCount: number;
  emailCount: number;
  passwordCount: number;
  passwordConfirmationCount: number;
  submitCount: number;
  unsupportedRequiredClipAount: number;
  captcha: "none" | "hcaptcha" | "unsupported";
  hcaptchaWidgetCount: number;
  hcaptchaResponseCount: number;
  hcaptchaSiteKey: string | null;
  publicProfileExampleUrl: string | null;
  publicProfileFinalUrl: string | null;
  publicProfileHttpStatus: number | null;
  publicProfileMarkerDetected: boolean;
}

export interface WordpressBuddyPressRegistrationContract {
  version: 1;
  family: WordpressBuddyPressFamily;
  extendedRegistration: WordpressStandardRegistrationContract | BuddyPressStandardRegistrationContract;
  hcaptcha: ExactHcaptchaRegistrationContract | null;
  publicProfileExampleUrl: string | null;
  publicProfileRequired?: false;
}

export interface WordpressBuddyPressContractBackfillState {
  version: 1;
  cursor: string;
  processedCandidates: number;
  observedCandidates: number;
  persistedContracts: number;
  skipped: Record<WordpressBuddyPressContractBackfillSkipReason, number>;
  errors: number;
  completed: boolean;
  updatedAt: string;
}

export interface WordpressBuddyPressContractBackfillPlan {
  eligible: number;
  remainingEligible: number;
  planned: WordpressBuddyPressContractBackfillPreparation[];
  nextCursor: string | null;
  completeAfterPlan: boolean;
}

/**
 * Cursoring happens after static family classification. This avoids spending
 * a whole bounded wave on unrelated imported candidates.
 */
export function planWordpressBuddyPressContractBackfill(
  candidates: WordpressBuddyPressContractBackfillCandidate[],
  options: { cursor?: string; maxCandidates: number; allowTestingStatus?: boolean }
): WordpressBuddyPressContractBackfillPlan {
  const eligible = candidates
    .map((candidate) => prepareWordpressBuddyPressContractBackfillCandidate(candidate, {
      allowTestingStatus: options.allowTestingStatus
    }))
    .filter((entry): entry is WordpressBuddyPressContractBackfillPreparation => Boolean(entry))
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
 * This is a read-only intake filter, not registration eligibility. A typed
 * contract is written only after a fresh browser observation proves it.
 */
export function prepareWordpressBuddyPressContractBackfillCandidate(
  candidate: WordpressBuddyPressContractBackfillCandidate,
  options: { allowTestingStatus?: boolean } = {}
): WordpressBuddyPressContractBackfillPreparation | null {
  if (candidate.status !== "added" && !(options.allowTestingStatus === true && candidate.status === "testing")) return null;
  const analysis = record(candidate.analysis);
  const map = record(analysis?.registrationMap);
  if (!analysis || record(analysis.registrationProbe) || record(map?.extendedRegistration)) return null;
  const family = candidateFamily(analysis, map);
  if (!family) return null;
  const registrationUrl = registrationTarget(candidate.url, map, family);
  if (!registrationUrl) return null;
  return {
    candidateId: candidate.id,
    domain: normalizedDomain(candidate.domain),
    candidateUrl: candidate.url,
    registrationUrl,
    family,
    publicProfileExampleUrl: publicProfileExample(analysis, map, candidate.url, family),
    analysis,
    updatedAt: candidate.updatedAt
  };
}

export function classifyWordpressBuddyPressRegistrationObservation(
  preparation: Pick<WordpressBuddyPressContractBackfillPreparation, "family" | "registrationUrl" | "publicProfileExampleUrl">,
  observation: WordpressBuddyPressRegistrationObservation,
  now = new Date(),
  options: { requirePublicProfile?: boolean } = {}
): { contract: WordpressBuddyPressRegistrationContract | null; reason: WordpressBuddyPressContractBackfillSkipReason | null } {
  const requirePublicProfile = options.requirePublicProfile !== false;
  if (observation.family !== preparation.family || !recentIso(observation.observedAt, now)) return { contract: null, reason: "invalid" };
  if (!sameRegistrationUrl(preparation.registrationUrl, observation.observedUrl)) return { contract: null, reason: "redirect_not_registration" };
  if (observation.captcha === "unsupported") return { contract: null, reason: "captcha_or_bot" };
  if (observation.unsupportedRequiredClipAount !== 0) return { contract: null, reason: "unsupported_required_control" };
  const publicProfile = preparation.publicProfileExampleUrl && samePublicProfile(preparation.registrationUrl, preparation.publicProfileExampleUrl, observation, preparation.family)
    ? observation.publicProfileFinalUrl!
    : null;
  if (requirePublicProfile && !publicProfile) {
    return { contract: null, reason: "public_profile_missing" };
  }
  if (requirePublicProfile && (!observation.publicProfileMarkerDetected || !isSuccessfulStatus(observation.publicProfileHttpStatus))) {
    return { contract: null, reason: "public_profile_not_public" };
  }
  const extendedRegistration = preparation.family === "wordpress"
    ? wordpressContract(preparation.registrationUrl, observation)
    : buddyPressContract(preparation.registrationUrl, observation);
  if (!extendedRegistration) return { contract: null, reason: "no_exact_form" };
  const hcaptcha = observation.captcha === "hcaptcha" ? exactHcaptcha(preparation, observation) : null;
  if (observation.captcha === "hcaptcha" && !hcaptcha) return { contract: null, reason: "captcha_or_bot" };
  return {
    reason: null,
    contract: {
      version: 1,
      family: preparation.family,
      extendedRegistration,
      hcaptcha,
      publicProfileExampleUrl: publicProfile,
      ...(requirePublicProfile ? {} : { publicProfileRequired: false as const })
    }
  };
}

export function buildWordpressBuddyPressRegistrationContract(
  preparation: Pick<WordpressBuddyPressContractBackfillPreparation, "family" | "registrationUrl" | "publicProfileExampleUrl">,
  observation: WordpressBuddyPressRegistrationObservation,
  now = new Date(),
  options: { requirePublicProfile?: boolean } = {}
) {
  return classifyWordpressBuddyPressRegistrationObservation(preparation, observation, now, options).contract;
}

/**
 * Persists only browser-proven static selectors and anonymous public-surface
 * evidence. It cannot queue a job, create an account, solve a CAPTCHA, or
 * grant a placement permission.
 */
export function mergeWordpressBuddyPressRegistrationContract(
  analysis: Record<string, unknown>,
  contract: WordpressBuddyPressRegistrationContract
) {
  const map = record(analysis.registrationMap);
  if (!map || record(analysis.registrationProbe) || record(map.extendedRegistration)) return null;
  const existingCapabilities = record(analysis.capabilities) ?? {};
  const fields = record(map.fields) ?? {};
  const isBuddyPress = contract.family === "buddypress";
  const hcaptchaBlocker = contract.hcaptcha
    ? [{ type: "captcha", severity: "manual_review", message: "Exact hCaptcha widget observed by GET-only browser contract backfill." }]
    : [];
  return {
    ...analysis,
    capabilities: {
      ...existingCapabilities,
      registrationFormDetected: true,
      captchaDetected: Boolean(contract.hcaptcha),
      botChallengeDetected: false,
      unsupportedRequiredFieldDetected: false,
      profileUrlDetected: contract.publicProfileRequired === false
        ? Boolean(existingCapabilities.profileUrlDetected)
        : true
    },
    ...(contract.publicProfileRequired === false
      ? { sprint500PersistedOnlyRegistration: sprint500PersistedOnlyPublicProfileRelaxation() }
      : {}),
    registrationMap: {
      ...map,
      version: number(map.version) ?? 1,
      mode: "registration",
      registrationUrl: contract.extendedRegistration.registrationUrl,
      fields: {
        ...fields,
        username: detectedField(contract.extendedRegistration.usernameSelector, "username"),
        email: detectedField(contract.extendedRegistration.emailSelector, "email"),
        ...(isBuddyPress ? {
          password: detectedField((contract.extendedRegistration as BuddyPressStandardRegistrationContract).passwordSelector, "password"),
          passwordConfirmation: detectedField((contract.extendedRegistration as BuddyPressStandardRegistrationContract).passwordConfirmationSelector, "password_confirmation")
        } : {})
      },
      submit: {
        selector: contract.extendedRegistration.submitSelector,
        evidence: [
          isBuddyPress ? "buddypress exact registration form observed" : "wordpress exact registration form observed",
          ...(contract.publicProfileRequired === false
            ? ["public profile proof not required for Sprint 500 persisted placement"]
            : ["GET-only anonymous public profile surface observed"])
        ]
      },
      extendedRegistration: contract.extendedRegistration,
      ...(contract.hcaptcha ? { hcaptcha: contract.hcaptcha } : {}),
      ...(contract.publicProfileRequired === false
        ? { publicProfileRequired: false, publicProfileEvidence: "not_required_for_persisted_placement" }
        : {}),
      blockers: mergeCaptchaBlocker(map.blockers, hcaptchaBlocker),
      discoveredEntryLinks: dedupeEntries([
        ...array(map.discoveredEntryLinks),
        ...(contract.publicProfileExampleUrl
          ? [{ url: contract.publicProfileExampleUrl, evidence: `GET-only ${contract.family} public profile observed` }]
          : [])
      ])
    }
  };
}

export function advanceWordpressBuddyPressContractBackfillState(input: {
  previous: WordpressBuddyPressContractBackfillState | null;
  cursor: string;
  processed: number;
  observed: number;
  persisted: number;
  skipped: Partial<Record<WordpressBuddyPressContractBackfillSkipReason, number>>;
  errors: number;
  completed: boolean;
  updatedAt?: string;
}): WordpressBuddyPressContractBackfillState {
  const skipped = emptySkips();
  for (const source of [input.previous?.skipped, input.skipped]) {
    for (const reason of Object.keys(skipped) as WordpressBuddyPressContractBackfillSkipReason[]) skipped[reason] += nonNegative(source?.[reason]);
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

export function wordpressBuddyPressSkipReasons(): Record<WordpressBuddyPressContractBackfillSkipReason, number> {
  return emptySkips();
}

function wordpressContract(registrationUrl: string, observation: WordpressBuddyPressRegistrationObservation): WordpressStandardRegistrationContract | null {
  const registration = publicUrl(registrationUrl);
  if (!registration || !isWordpressRegistrationRoute(registration) ||
    observation.formCount !== 1 || !sameUrl(observation.formActionUrl, registration.toString()) ||
    observation.usernameCount !== 1 || observation.emailCount !== 1 || observation.passwordCount !== 0 ||
    observation.passwordConfirmationCount !== 0 || observation.submitCount !== 1) return null;
  const login = new URL(registration.toString());
  login.search = "";
  return {
    kind: "wordpress_standard_password_reset_v1",
    registrationUrl: registration.toString(),
    loginUrl: login.toString(),
    passwordResetUrlContains: `${login.toString()}?action=rp`,
    formSelector: "form#registerform[name='registerform']",
    usernameSelector: "input#user_login[name='user_login']",
    emailSelector: "input#user_email[name='user_email']",
    submitSelector: "input#wp-submit[name='wp-submit'][type='submit']",
    resetFormSelector: "form#resetpassform",
    resetPasswordSelector: "input#pass1[name='pass1']",
    resetPasswordConfirmationSelector: "input#pass2[name='pass2']",
    resetSubmitSelector: "button#wp-submit[type='submit'], input#wp-submit[type='submit']",
    publicSurfaceContract: "cohort:author_profile"
  };
}

function buddyPressContract(registrationUrl: string, observation: WordpressBuddyPressRegistrationObservation): BuddyPressStandardRegistrationContract | null {
  const registration = publicUrl(registrationUrl);
  if (!registration || !isBuddyPressRegistrationRoute(registration) ||
    observation.formCount !== 1 || !sameUrl(observation.formActionUrl, registration.toString()) ||
    observation.usernameCount !== 1 || observation.emailCount !== 1 || observation.passwordCount !== 1 ||
    observation.passwordConfirmationCount !== 1 || observation.submitCount !== 1) return null;
  return {
    kind: "wordpress_buddypress_standard_v1",
    registrationUrl: registration.toString(),
    loginUrl: new URL("wp-login.php", registration).toString(),
    formSelector: "form#signup_form[name='signup_form']",
    usernameSelector: "input#signup_username[name='signup_username']",
    emailSelector: "input#signup_email[name='signup_email']",
    passwordSelector: "input#signup_password[name='signup_password']",
    passwordConfirmationSelector: "input#signup_password_confirm[name='signup_password_confirm']",
    submitSelector: "input#signup_submit[name='signup_submit'][type='submit']",
    publicSurfaceContract: "surface_seed:community_member"
  };
}

function exactHcaptcha(
  preparation: Pick<WordpressBuddyPressContractBackfillPreparation, "registrationUrl">,
  observation: WordpressBuddyPressRegistrationObservation
): ExactHcaptchaRegistrationContract | null {
  const siteKey = observation.hcaptchaSiteKey?.trim() ?? "";
  const formSelector = observation.family === "wordpress" ? "form#registerform[name='registerform']" : "form#signup_form[name='signup_form']";
  if (observation.hcaptchaWidgetCount !== 1 || observation.hcaptchaResponseCount !== 1 || !/^[A-Za-z0-9_-]{6,256}$/.test(siteKey)) return null;
  return {
    contractVersion: "exact_registration_v1",
    kind: "hcaptcha",
    formSelector,
    siteKey,
    siteKeySelector: `${formSelector} .h-captcha[data-sitekey]`,
    responseSelector: `${formSelector} textarea[name='h-captcha-response']`,
    observedUrl: canonicalUrl(preparation.registrationUrl),
    observedAt: observation.observedAt,
    browserProxyMode: "proxyless_required"
  };
}

function candidateFamily(analysis: Record<string, unknown>, map: Record<string, unknown> | null): WordpressBuddyPressFamily | null {
  const evidence = [
    analysis.pageTitle, analysis.platform, analysis.engine, analysis.discoveryEngine,
    record(analysis.admission)?.engine, record(analysis.admission)?.family,
    map?.engine, map?.family, map?.entryUrl, map?.registrationUrl
  ].filter((value): value is string => typeof value === "string").join("\n").toLowerCase();
  if (/\bbuddypress\b/.test(evidence)) return "buddypress";
  return /\bwordpress\b|wp-(?:login|signup|register)\.php/.test(evidence) ? "wordpress" : null;
}

function registrationTarget(candidateUrl: string, map: Record<string, unknown> | null, family: WordpressBuddyPressFamily) {
  const mapped = publicSameCandidateHostUrl(stringValue(map?.registrationUrl), candidateUrl);
  if (family === "wordpress") {
    if (mapped && isWordpressRegistrationRoute(mapped)) return mapped.toString();
    const candidate = publicUrl(candidateUrl);
    if (!candidate) return null;
    return new URL("/wp-login.php?action=register", candidate.origin).toString();
  }
  if (mapped && isBuddyPressRegistrationRoute(mapped)) return mapped.toString();
  const profile = publicProfileExampleFromValues([candidateUrl, ...array(map?.discoveredEntryLinks).map(record).map((entry) => stringValue(entry?.url))], candidateUrl, family);
  if (!profile) return null;
  const match = profile.pathname.match(/^(.*)\/members\/[a-z0-9][a-z0-9._-]{0,59}(?:\/(?:profile|activity))?\/?$/i);
  return match ? new URL(`${match[1] || ""}/register/`, profile.origin).toString() : null;
}

function publicProfileExample(analysis: Record<string, unknown>, map: Record<string, unknown> | null, candidateUrl: string, family: WordpressBuddyPressFamily) {
  const workbook = record(analysis.workbookInstructionEvidence);
  return publicProfileExampleFromValues([
    candidateUrl,
    ...array(map?.discoveredEntryLinks).map(record).map((entry) => stringValue(entry?.url)),
    ...array(workbook?.publicUrlExamples).map(stringValue)
  ], candidateUrl, family)?.toString() ?? null;
}

function publicProfileExampleFromValues(values: Array<string | null>, candidateUrl: string, family: WordpressBuddyPressFamily) {
  const candidate = publicUrl(candidateUrl);
  if (!candidate) return null;
  return values.map(publicUrl).find((url): url is URL => url !== null &&
    normalizedDomain(url.hostname) === normalizedDomain(candidate.hostname) && isPublicProfileUrl(url, family)) ?? null;
}

function samePublicProfile(registrationUrl: string, requested: string, observation: WordpressBuddyPressRegistrationObservation, family: WordpressBuddyPressFamily) {
  const registration = publicUrl(registrationUrl);
  const expected = publicUrl(requested);
  const final = publicUrl(observation.publicProfileFinalUrl);
  return Boolean(registration && expected && final && registration.origin === expected.origin && expected.origin === final.origin && sameUrl(expected.toString(), final.toString()) && isPublicProfileUrl(final, family));
}

function isPublicProfileUrl(url: URL, family: WordpressBuddyPressFamily) {
  if (url.search || url.hash) return false;
  return family === "wordpress"
    ? /\/author\/[a-z0-9][a-z0-9._-]{0,59}\/?$/i.test(url.pathname)
    : /\/members\/[a-z0-9][a-z0-9._-]{0,59}(?:\/(?:profile|activity))?\/?$/i.test(url.pathname);
}

function isWordpressRegistrationRoute(url: URL) {
  return /\/wp-login\.php$/i.test(url.pathname) && [...url.searchParams.entries()].length === 1 && url.searchParams.get("action")?.toLowerCase() === "register";
}
function isBuddyPressRegistrationRoute(url: URL) { return !url.search && !url.hash && /\/(?:register|signup)\/?$/i.test(url.pathname); }
function sameRegistrationUrl(expected: string, observed: string) { return sameUrl(expected, observed); }
function sameUrl(left: string | null, right: string) {
  const a = publicUrl(left), b = publicUrl(right);
  return Boolean(a && b && a.protocol === b.protocol && a.host === b.host && a.pathname === b.pathname && a.search === b.search && !b.hash);
}
function publicSameCandidateHostUrl(input: string | null, candidateUrl: string) {
  const url = publicUrl(input), candidate = publicUrl(candidateUrl);
  return url && candidate && normalizedDomain(url.hostname) === normalizedDomain(candidate.hostname) ? url : null;
}
function canonicalUrl(input: string) { const url = new URL(input); url.hash = ""; return url.toString(); }
function isSuccessfulStatus(status: number | null) { return typeof status === "number" && status >= 200 && status < 300; }
function recentIso(input: string, now: Date) { const value = new Date(input); const age = now.getTime() - value.getTime(); return Number.isFinite(value.getTime()) && age >= 0 && age <= CONTRACT_MAX_AGE_MS ? value : null; }
function detectedField(selector: string, kind: string) { return { selector, kind, required: true, source: "detected" }; }
function mergeCaptchaBlocker(existing: unknown, addition: unknown[]) { const blockers = array(existing); return addition.length && !blockers.some((entry) => record(entry)?.type === "captcha") ? [...blockers, ...addition] : blockers; }
function dedupeEntries(entries: unknown[]) { const seen = new Set<string>(); return entries.filter((entry) => { const url = stringValue(record(entry)?.url); if (!url || seen.has(url)) return false; seen.add(url); return true; }); }
function emptySkips(): Record<WordpressBuddyPressContractBackfillSkipReason, number> { return { invalid: 0, redirect_not_registration: 0, no_exact_form: 0, captcha_or_bot: 0, unsupported_required_control: 0, public_profile_missing: 0, public_profile_not_public: 0 }; }
function normalizedDomain(input: string) { return normalizeDomain(input) || input.trim().toLowerCase().replace(/^www\./, ""); }
function publicUrl(input: string | null | undefined) { try { const url = input ? new URL(input) : null; return url && ["http:", "https:"].includes(url.protocol) && url.hostname && !url.username && !url.password && !url.hash ? url : null; } catch { return null; } }
function record(input: unknown): Record<string, unknown> | null { return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null; }
function array(input: unknown) { return Array.isArray(input) ? input : []; }
function stringValue(input: unknown) { return typeof input === "string" && input.trim() ? input.trim() : null; }
function number(input: unknown) { return typeof input === "number" && Number.isInteger(input) && input > 0 ? input : null; }
function nonNegative(input: unknown) { return Number.isInteger(input) && Number(input) >= 0 ? Number(input) : 0; }
