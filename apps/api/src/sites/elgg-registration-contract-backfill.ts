import { normalizeDomain } from "@veriflow/shared";
import type { ElggStandardRegistrationContract } from "./site-intake-analysis";

const MAX_OBSERVATION_AGE_MS = 5 * 60_000;
const ELGG_KIND = "elgg_standard_registration_v1";

export type ElggContractBackfillSkipReason =
  | "invalid"
  | "stale_observation"
  | "redirect_non_registration"
  | "no_exact_form"
  | "captcha_or_bot"
  | "unsupported_required_controls"
  | "public_profile_missing"
  | "public_profile_not_public";

export interface ElggContractBackfillCandidate {
  id: string;
  domain: string;
  url: string;
  status: string;
  analysis: unknown;
  updatedAt: Date;
}

export interface ElggContractBackfillPreparation {
  candidateId: string;
  domain: string;
  candidateUrl: string;
  registrationUrl: string;
  analysis: Record<string, unknown>;
  updatedAt: Date;
}

/** Facts obtained only from anonymous document GETs. No CSRF values are retained. */
export interface ElggRegistrationObservation {
  observedUrl: string;
  observedAt: string;
  formCount: number;
  formMethod: string | null;
  formActionUrl: string | null;
  nameCount: number;
  emailCount: number;
  usernameCount: number;
  passwordCount: number;
  passwordConfirmationCount: number;
  requiredExactFieldCount: number;
  csrfTokenCount: number;
  csrfTimestampCount: number;
  freshCsrfTokenCount: number;
  freshCsrfTimestampCount: number;
  submitCount: number;
  unsupportedRequiredClipAount: number;
  captchaDetected: boolean;
  botChallengeDetected: boolean;
  publicProfileExampleUrl: string | null;
  publicProfileFinalUrl: string | null;
  publicProfileHttpStatus: number | null;
  publicProfileMarkerDetected: boolean;
}

/**
 * Select only an existing, classified Elgg candidate. The browser observer is
 * responsible for proving the actual stock form on a fresh GET response.
 */
export function prepareElggContractBackfillCandidate(
  candidate: ElggContractBackfillCandidate
): ElggContractBackfillPreparation | null {
  if (candidate.status !== "added") return null;
  const analysis = record(candidate.analysis);
  const map = record(analysis?.registrationMap);
  if (!analysis || !map || map.mode !== "registration" || record(analysis.registrationProbe) || record(map.extendedRegistration)) return null;
  if (!hasElggMarker(analysis, map)) return null;
  const registrationUrl = sameCandidateHostElggRegistrationUrl(stringValue(map.registrationUrl), candidate.url);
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
 * Converts only a recent exact Elgg observation into the existing one-shot
 * executor contract. It never fills, submits, solves a CAPTCHA, opens mail,
 * creates an account, or queues a registration job.
 */
export function classifyElggRegistrationObservation(
  preparation: Pick<ElggContractBackfillPreparation, "registrationUrl">,
  observation: ElggRegistrationObservation,
  now = new Date()
): { contract: ElggStandardRegistrationContract | null; reason: ElggContractBackfillSkipReason | null } {
  const observedAt = recentIso(observation.observedAt, now);
  if (!observedAt) return { contract: null, reason: "stale_observation" };
  if (
    !sameElggRegistrationUrl(preparation.registrationUrl, observation.observedUrl) ||
    !sameElggActionUrl(preparation.registrationUrl, observation.formActionUrl)
  ) return { contract: null, reason: "redirect_non_registration" };
  if (observation.captchaDetected || observation.botChallengeDetected) return { contract: null, reason: "captcha_or_bot" };
  if (
    observation.formCount !== 1 || observation.formMethod !== "post" ||
    observation.nameCount !== 1 || observation.emailCount !== 1 ||
    observation.usernameCount !== 1 || observation.passwordCount !== 1 ||
    observation.passwordConfirmationCount !== 1 || observation.requiredExactFieldCount !== 5 ||
    observation.csrfTokenCount !== 1 || observation.csrfTimestampCount !== 1 ||
    observation.freshCsrfTokenCount !== 1 || observation.freshCsrfTimestampCount !== 1 ||
    observation.submitCount !== 1
  ) return { contract: null, reason: "no_exact_form" };
  if (observation.unsupportedRequiredClipAount !== 0) return { contract: null, reason: "unsupported_required_controls" };

  const profile = exactElggPublicProfileUrl(observation.publicProfileExampleUrl, preparation.registrationUrl);
  const finalProfile = exactElggPublicProfileUrl(observation.publicProfileFinalUrl, preparation.registrationUrl);
  if (!profile || !finalProfile) return { contract: null, reason: "public_profile_missing" };
  if (!sameCanonicalUrl(profile, finalProfile) || (observation.publicProfileHttpStatus ?? 599) < 200 ||
    (observation.publicProfileHttpStatus ?? 599) >= 300 || !observation.publicProfileMarkerDetected) {
    return { contract: null, reason: "public_profile_not_public" };
  }

  return {
    reason: null,
    contract: {
      kind: ELGG_KIND,
      registrationUrl: canonicalUrl(preparation.registrationUrl)!,
      registrationActionUrl: elggActionUrl(preparation.registrationUrl)!,
      publicProfileExampleUrl: profile.toString(),
      formSelector: "form.elgg-form-register",
      csrfTokenSelector: "input[name='__elgg_token']",
      csrfTimestampSelector: "input[name='__elgg_ts']",
      nameSelector: "input[name='name']",
      emailSelector: "input[name='email']",
      usernameSelector: "input[name='username']",
      passwordSelector: "input[name='password']",
      passwordConfirmationSelector: "input[name='password2']",
      submitSelector: "input[type='submit']"
    }
  };
}

export function buildElggRegistrationContract(
  preparation: Pick<ElggContractBackfillPreparation, "registrationUrl">,
  observation: ElggRegistrationObservation,
  now = new Date()
) {
  return classifyElggRegistrationObservation(preparation, observation, now).contract;
}

/**
 * Stores selectors accepted by the already-existing one-shot Elgg executor.
 * Its fresh page load still obtains the CSRF pair at execution time; this
 * merge intentionally stores neither token values nor an account identity.
 */
export function mergeElggRegistrationContract(
  analysis: Record<string, unknown>,
  contract: ElggStandardRegistrationContract
) {
  const map = record(analysis.registrationMap);
  if (!map || record(map.extendedRegistration) || record(analysis.registrationProbe)) return null;
  const { requiredCheckboxes: _oldRequiredCheckboxes, hcaptcha: _oldHcaptcha, ...safeMap } = map;
  const previousFields = record(map.fields) ?? {};
  const previousSubmitEvidence = array(record(map.submit)?.evidence)
    .filter((entry): entry is string => typeof entry === "string" && !/^form\s+action=/i.test(entry));
  return {
    ...analysis,
    capabilities: {
      ...(record(analysis.capabilities) ?? {}),
      registrationFormDetected: true,
      captchaDetected: false,
      botChallengeDetected: false,
      unsupportedRequiredFieldDetected: false,
      profileUrlDetected: true
    },
    registrationMap: {
      ...safeMap,
      mode: "registration",
      registrationUrl: contract.registrationUrl,
      fields: {
        ...previousFields,
        email: detectedField(contract.emailSelector),
        password: detectedField(contract.passwordSelector),
        passwordConfirmation: detectedField(contract.passwordConfirmationSelector),
        username: detectedField(contract.usernameSelector)
      },
      submit: {
        selector: contract.submitSelector,
        evidence: unique([
          ...previousSubmitEvidence,
          "form class=elgg-form-register",
          "form method=post",
          `form action=${contract.registrationActionUrl}`,
          "elgg standard registration form observed",
          `elgg public profile=${contract.publicProfileExampleUrl}`
        ])
      },
      discoveredEntryLinks: uniqueEntries([
        ...array(map.discoveredEntryLinks),
        { url: contract.publicProfileExampleUrl, evidence: "GET-only anonymous Elgg public profile surface verified" }
      ]),
      extendedRegistration: contract
    }
  };
}

function hasElggMarker(analysis: Record<string, unknown>, map: Record<string, unknown>) {
  const admission = record(analysis.admission);
  return [
    analysis.pageTitle, analysis.discoveryEngine, analysis.engine, analysis.platform,
    admission?.engine, admission?.family, map.engine, map.family, map.registrationUrl
  ]
    .filter((value): value is string => typeof value === "string")
    .join("\n")
    .toLowerCase()
    .includes("elgg");
}

function sameCandidateHostElggRegistrationUrl(input: string | null, candidateUrl: string) {
  const registration = exactUrl(input);
  const candidate = exactUrl(candidateUrl);
  if (!registration || !candidate || normalizeDomain(registration.hostname) !== normalizeDomain(candidate.hostname)) return null;
  return isElggRegistrationRoute(registration) ? canonicalUrl(registration.toString()) : null;
}

function sameElggRegistrationUrl(expected: string, observed: string | null) {
  const first = exactUrl(expected);
  const second = exactUrl(observed);
  return Boolean(first && second && sameCanonicalUrl(first, second) && isElggRegistrationRoute(first) && isElggRegistrationRoute(second));
}

function sameElggActionUrl(registrationInput: string, actionInput: string | null) {
  const expected = elggActionUrl(registrationInput);
  const action = exactUrl(actionInput);
  return Boolean(expected && action && sameCanonicalUrl(new URL(expected), action));
}

function elggActionUrl(registrationInput: string) {
  const registration = exactUrl(registrationInput);
  const prefix = registration ? applicationPrefix(registration.pathname) : null;
  if (!registration || prefix === null) return null;
  const action = new URL(registration.origin);
  action.pathname = `${prefix === "/" ? "" : prefix}/action/register`;
  return action.toString();
}

function exactElggPublicProfileUrl(input: string | null, registrationInput: string) {
  const profile = exactUrl(input);
  const registration = exactUrl(registrationInput);
  const prefix = registration ? applicationPrefix(registration.pathname) : null;
  if (!profile || !registration || prefix === null || profile.origin !== registration.origin || profile.search || !isElggPublicProfilePath(profile.pathname, prefix)) return null;
  return canonicalProfileUrl(profile);
}

function isElggRegistrationRoute(url: URL) {
  return !url.search && applicationPrefix(url.pathname) !== null;
}

function applicationPrefix(pathname: string) {
  const path = canonicalPath(pathname);
  if (!/\/register$/i.test(path)) return null;
  const prefix = path.slice(0, -"/register".length);
  return prefix || "/";
}

function isElggPublicProfilePath(pathname: string, prefix: string) {
  const escapedPrefix = prefix === "/" ? "" : escapeRegExp(prefix);
  return new RegExp(`^${escapedPrefix}/profile/[a-z0-9][a-z0-9._-]{0,79}$`, "i").test(canonicalPath(pathname));
}

function canonicalUrl(input: string) {
  const url = exactUrl(input);
  if (!url || url.search || url.hash) return null;
  url.pathname = canonicalPath(url.pathname);
  return url.toString();
}

function canonicalProfileUrl(url: URL) {
  const copy = new URL(url.toString());
  copy.pathname = canonicalPath(copy.pathname);
  copy.hash = "";
  return copy;
}

function sameCanonicalUrl(left: URL, right: URL) {
  return left.protocol === right.protocol && left.host === right.host &&
    canonicalPath(left.pathname) === canonicalPath(right.pathname) && left.search === right.search;
}

function canonicalPath(input: string) {
  const path = `/${input.split("/").filter(Boolean).join("/")}`;
  return path === "/" ? path : path.replace(/\/+$/, "");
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

function detectedField(selector: string) { return { selector, source: "detected", required: true }; }
function unique(values: string[]) { return [...new Set(values.filter((value) => value.trim()))]; }
function uniqueEntries(entries: unknown[]) {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    const url = stringValue(record(entry)?.url);
    if (!url || seen.has(url)) return false;
    seen.add(url);
    return true;
  });
}
function record(value: unknown): Record<string, unknown> | null { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null; }
function stringValue(value: unknown) { return typeof value === "string" && value.trim() ? value.trim() : null; }
function array(value: unknown) { return Array.isArray(value) ? value : []; }
function escapeRegExp(value: string) { return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }
