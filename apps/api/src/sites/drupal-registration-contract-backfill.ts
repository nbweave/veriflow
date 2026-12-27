import { normalizeDomain } from "@veriflow/shared";

const MAX_OBSERVATION_AGE_MS = 5 * 60_000;
const OBSERVED_KIND = "drupal_exact_user_register_observed_v1";
const CAPTCHA_DEFERRED_KIND = "drupal_exact_user_register_captcha_required_v1";

export type DrupalContractBackfillSkipReason =
  | "invalid"
  | "stale_observation"
  | "redirect_non_registration"
  | "no_exact_form"
  | "captcha_or_bot"
  | "unsupported_required_controls"
  | "public_profile_missing"
  | "public_profile_not_public";

export interface DrupalContractBackfillCandidate {
  id: string;
  domain: string;
  url: string;
  status: string;
  analysis: unknown;
  updatedAt: Date;
}

export interface DrupalContractBackfillPreparation {
  candidateId: string;
  domain: string;
  candidateUrl: string;
  registrationUrl: string;
  analysis: Record<string, unknown>;
  updatedAt: Date;
}

/** Immutable facts collected from anonymous document GETs only. */
export interface DrupalRegistrationObservation {
  observedUrl: string;
  observedAt: string;
  formCount: number;
  formMethod: string | null;
  formActionUrl: string | null;
  usernameCount: number;
  emailCount: number;
  passwordCount: number;
  passwordConfirmationCount: number;
  formBuildIdCount: number;
  formTokenCount: number;
  formIdCount: number;
  submitCount: number;
  unsupportedRequiredClipAount: number;
  captchaDetected: boolean;
  botChallengeDetected: boolean;
  publicProfileExampleUrl: string | null;
  publicProfileFinalUrl: string | null;
  publicProfileHttpStatus: number | null;
  publicProfileMarkerDetected: boolean;
}

interface DrupalExactRegistrationContractBase {
  version: 1;
  registrationUrl: string;
  observedUrl: string;
  observedAt: string;
  formSelector: "form#user-register-form";
  formActionUrl: string;
  usernameSelector: "input#edit-name[name='name']";
  emailSelector: "input#edit-mail[name='mail']";
  passwordSelector: "input#edit-pass-pass1[name='pass[pass1]']";
  passwordConfirmationSelector: "input#edit-pass-pass2[name='pass[pass2]']";
  formBuildIdSelector: "input[name='form_build_id'][type='hidden']";
  formTokenSelector: "input[name='form_token'][type='hidden']";
  formIdSelector: "input[name='form_id'][value='user_register_form'][type='hidden']";
  submitSelector: "#edit-submit";
  publicProfileExampleUrl: string;
}

/** A complete Drupal form observation with no CAPTCHA or bot wall. */
export interface DrupalExactRegistrationContract extends DrupalExactRegistrationContractBase {
  kind: typeof OBSERVED_KIND;
  captcha: "not_required";
}

/**
 * A complete Drupal form observation with an explicit token challenge. It is
 * evidence for a future dedicated Drupal CAPTCHA lane only, never an
 * executable registration recipe.
 */
export interface DrupalCaptchaDeferredRegistrationContract extends DrupalExactRegistrationContractBase {
  kind: typeof CAPTCHA_DEFERRED_KIND;
  captcha: "required";
}

export type DrupalObservedRegistrationContract =
  | DrupalExactRegistrationContract
  | DrupalCaptchaDeferredRegistrationContract;

/**
 * Select an already classified Drupal row. `/user/register` is Drupal's
 * stable canonical endpoint; a deployment prefix such as `/en` is preserved,
 * but aliases and query-bearing routes are deliberately not guessed.
 */
export function prepareDrupalContractBackfillCandidate(
  candidate: DrupalContractBackfillCandidate
): DrupalContractBackfillPreparation | null {
  if (candidate.status !== "added") return null;
  const analysis = record(candidate.analysis);
  const map = record(analysis?.registrationMap);
  if (!analysis || !map || map.mode !== "registration" || record(analysis.registrationProbe) || record(map.drupalExactRegistration)) return null;
  if (!hasDrupalMarker(analysis, map)) return null;
  const registrationUrl = sameCandidateHostDrupalRegistrationUrl(stringValue(map.registrationUrl), candidate.url);
  if (!registrationUrl) return null;
  return {
    candidateId: candidate.id,
    domain: normalizeDomain(candidate.domain),
    candidateUrl: candidate.url,
    registrationUrl,
    analysis,
    updatedAt: candidate.updatedAt
  };
}

/**
 * Converts only a fresh, exact anonymous observation into a data-only Drupal
 * contract. It never chooses an account name, opens a mailbox, or submits a
 * form.
 */
export function classifyDrupalRegistrationObservation(
  preparation: Pick<DrupalContractBackfillPreparation, "registrationUrl">,
  observation: DrupalRegistrationObservation,
  now = new Date()
): { contract: DrupalObservedRegistrationContract | null; reason: DrupalContractBackfillSkipReason | null } {
  const observedAt = recentIso(observation.observedAt, now);
  if (!observedAt) return { contract: null, reason: "stale_observation" };
  if (!sameDrupalRegistrationUrl(preparation.registrationUrl, observation.observedUrl) ||
    !sameDrupalRegistrationUrl(preparation.registrationUrl, observation.formActionUrl)) {
    return { contract: null, reason: "redirect_non_registration" };
  }
  if (observation.botChallengeDetected) return { contract: null, reason: "captcha_or_bot" };
  if (
    observation.formCount !== 1 || observation.formMethod !== "post" ||
    observation.usernameCount !== 1 || observation.emailCount !== 1 ||
    observation.passwordCount !== 1 || observation.passwordConfirmationCount !== 1 ||
    observation.formBuildIdCount !== 1 || observation.formTokenCount !== 1 ||
    observation.formIdCount !== 1 || observation.submitCount !== 1
  ) return { contract: null, reason: "no_exact_form" };
  if (observation.unsupportedRequiredClipAount !== 0) return { contract: null, reason: "unsupported_required_controls" };

  const profile = exactDrupalPublicProfileUrl(observation.publicProfileExampleUrl, preparation.registrationUrl);
  const profileFinal = exactDrupalPublicProfileUrl(observation.publicProfileFinalUrl, preparation.registrationUrl);
  if (!profile || !profileFinal) return { contract: null, reason: "public_profile_missing" };
  if (!sameCanonicalUrl(profile, profileFinal)) return { contract: null, reason: "public_profile_not_public" };
  if ((observation.publicProfileHttpStatus ?? 599) < 200 || (observation.publicProfileHttpStatus ?? 599) >= 300 || !observation.publicProfileMarkerDetected) {
    return { contract: null, reason: "public_profile_not_public" };
  }

  const base: DrupalExactRegistrationContractBase = {
    version: 1,
    registrationUrl: canonicalUrl(preparation.registrationUrl)!,
    observedUrl: canonicalUrl(observation.observedUrl)!,
    observedAt: observedAt.toISOString(),
    formSelector: "form#user-register-form",
    formActionUrl: canonicalUrl(observation.formActionUrl)!,
    usernameSelector: "input#edit-name[name='name']",
    emailSelector: "input#edit-mail[name='mail']",
    passwordSelector: "input#edit-pass-pass1[name='pass[pass1]']",
    passwordConfirmationSelector: "input#edit-pass-pass2[name='pass[pass2]']",
    formBuildIdSelector: "input[name='form_build_id'][type='hidden']",
    formTokenSelector: "input[name='form_token'][type='hidden']",
    formIdSelector: "input[name='form_id'][value='user_register_form'][type='hidden']",
    submitSelector: "#edit-submit",
    publicProfileExampleUrl: profile.toString()
  };
  return {
    reason: null,
    contract: observation.captchaDetected
      ? { ...base, kind: CAPTCHA_DEFERRED_KIND, captcha: "required" }
      : { ...base, kind: OBSERVED_KIND, captcha: "not_required" }
  };
}

export function buildDrupalRegistrationContract(
  preparation: Pick<DrupalContractBackfillPreparation, "registrationUrl">,
  observation: DrupalRegistrationObservation,
  now = new Date()
) {
  return classifyDrupalRegistrationObservation(preparation, observation, now).contract;
}

/**
 * The exact Drupal facts intentionally remain inside a data-only contract.
 * In particular, this does not restore stale generic `fields` or `submit`
 * map entries: no existing generic registration executor can consume it.
 * A future Drupal-specific execution adapter must opt in and separately
 * handle CAPTCHA contracts.
 */
export function mergeDrupalRegistrationContract(
  analysis: Record<string, unknown>,
  contract: DrupalObservedRegistrationContract
) {
  const map = record(analysis.registrationMap);
  if (!map || record(map.drupalExactRegistration) || record(analysis.registrationProbe)) return null;
  const {
    fields: _staleFields,
    submit: _staleSubmit,
    requiredCheckboxes: _staleRequiredCheckboxes,
    ...safeMap
  } = map;
  const capabilities = record(analysis.capabilities) ?? {};
  return {
    ...analysis,
    capabilities: {
      ...capabilities,
      registrationFormDetected: true,
      captchaDetected: contract.captcha === "required",
      botChallengeDetected: false,
      unsupportedRequiredFieldDetected: false,
      profileUrlDetected: true
    },
    registrationMap: {
      ...safeMap,
      mode: "registration",
      registrationUrl: contract.registrationUrl,
      discoveredEntryLinks: dedupeEntries([
        ...array(map.discoveredEntryLinks),
        { url: contract.publicProfileExampleUrl, evidence: "GET-only anonymous Drupal user profile surface verified" }
      ]),
      drupalExactRegistration: contract
    }
  };
}

export function isDrupalCaptchaDeferredRegistrationContract(input: unknown) {
  const contract = record(input);
  return contract?.kind === CAPTCHA_DEFERRED_KIND && contract.captcha === "required";
}

function hasDrupalMarker(analysis: Record<string, unknown>, map: Record<string, unknown>) {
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
    map.registrationUrl
  ]
    .filter((value): value is string => typeof value === "string")
    .join("\n")
    .toLowerCase()
    .includes("drupal");
}

function sameCandidateHostDrupalRegistrationUrl(input: string | null, candidateUrl: string) {
  const registration = exactUrl(input);
  const candidate = exactUrl(candidateUrl);
  if (!registration || !candidate || normalizeDomain(registration.hostname) !== normalizeDomain(candidate.hostname)) return null;
  return isDrupalRegistrationRoute(registration) ? canonicalUrl(registration.toString()) : null;
}

function exactDrupalPublicProfileUrl(input: string | null, registrationUrl: string) {
  const profile = exactUrl(input);
  const registration = exactUrl(registrationUrl);
  if (!profile || !registration || profile.origin !== registration.origin || profile.search || profile.hash) return null;
  const prefix = applicationPrefix(registration.pathname);
  if (prefix === null || !isDrupalPublicProfilePath(profile.pathname, prefix)) return null;
  return canonicalUrl(profile.toString()) ? new URL(canonicalUrl(profile.toString())!) : null;
}

function sameDrupalRegistrationUrl(left: string, right: string | null) {
  const leftUrl = exactUrl(left);
  const rightUrl = exactUrl(right);
  return Boolean(leftUrl && rightUrl && isDrupalRegistrationRoute(leftUrl) && isDrupalRegistrationRoute(rightUrl) && sameCanonicalUrl(leftUrl, rightUrl));
}

function isDrupalRegistrationRoute(url: URL) {
  return !url.search && !url.hash && applicationPrefix(url.pathname) !== null;
}

function applicationPrefix(pathname: string) {
  const path = canonicalPath(pathname);
  if (!/\/user\/register$/i.test(path)) return null;
  const prefix = path.slice(0, -"/user/register".length);
  return prefix || "/";
}

function isDrupalPublicProfilePath(pathname: string, prefix: string) {
  const escapedPrefix = prefix === "/" ? "" : escapeRegExp(prefix);
  return new RegExp(`^${escapedPrefix}/user/[1-9][0-9]{0,11}$`, "i").test(canonicalPath(pathname));
}

function sameCanonicalUrl(left: URL, right: URL) {
  return left.protocol === right.protocol && left.host === right.host && canonicalPath(left.pathname) === canonicalPath(right.pathname) && left.search === right.search;
}

function canonicalUrl(input: string | null) {
  const url = exactUrl(input);
  if (!url || url.search || url.hash) return null;
  url.pathname = canonicalPath(url.pathname);
  return url.toString();
}

function exactUrl(input: string | null) {
  if (!input) return null;
  try {
    const url = new URL(input);
    return ["http:", "https:"].includes(url.protocol) && url.hostname && !url.username && !url.password && !url.hash ? url : null;
  } catch {
    return null;
  }
}

function recentIso(input: string, now: Date) {
  const value = new Date(input);
  const age = now.getTime() - value.getTime();
  return Number.isFinite(value.getTime()) && age >= 0 && age <= MAX_OBSERVATION_AGE_MS ? value : null;
}

function canonicalPath(input: string) {
  const path = `/${input.split("/").filter(Boolean).join("/")}`;
  return path === "/" ? path : path.replace(/\/+$/, "");
}

function escapeRegExp(input: string) { return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }
function record(input: unknown): Record<string, unknown> | null { return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null; }
function stringValue(input: unknown) { return typeof input === "string" && input.trim() ? input.trim() : null; }
function array(input: unknown) { return Array.isArray(input) ? input : []; }
function dedupeEntries(entries: unknown[]) {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    const url = stringValue(record(entry)?.url);
    if (!url || seen.has(url)) return false;
    seen.add(url);
    return true;
  });
}
