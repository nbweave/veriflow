import { normalizeDomain } from "@veriflow/shared";

const CONTRACT_MAX_AGE_MS = 5 * 60_000;

export type LoginContractBackfillSkipReason =
  | "no_exact_login_form"
  | "captcha_or_bot"
  | "sso_or_external"
  | "redirect_cross_origin"
  | "unsupported_required_control"
  /** The anonymous GET returned an HTTP response outside the usable range. */
  | "http_status"
  /** Navigation or DOM attachment reached its configured deadline. */
  | "navigation_timeout"
  /** Navigation failed without exposing a usable HTTP response. */
  | "navigation_error"
  | "invalid";

export interface LoginContractBackfillCandidate {
  id: string;
  domain: string;
  url: string;
  status: string;
  analysis: unknown;
  updatedAt: Date;
}

export interface LoginContractBackfillPreparation {
  candidateId: string;
  domain: string;
  candidateUrl: string;
  loginEntryUrl: string;
  analysis: Record<string, unknown>;
  updatedAt: Date;
}

/**
 * Immutable facts captured from one anonymous, GET-only browser page. The
 * observation carries neither credentials nor cookies, and is deliberately
 * insufficient to run a login by itself.
 */
export interface AuthenticatedLoginObservation {
  observedUrl: string;
  observedAt: string;
  formCount: number;
  formId: string | null;
  formAction: string | null;
  formActionSameOrigin: boolean;
  identifierSelector: string | null;
  identifierKind: "email" | "username" | "username_or_email" | null;
  passwordSelector: string | null;
  submitSelector: string | null;
  submitCount: number;
  unsupportedRequiredClipAount: number;
  captchaDetected: boolean;
  botChallengeDetected: boolean;
  ssoDetected: boolean;
  externalFormActionDetected: boolean;
}

export interface ExactAuthenticatedLoginContract {
  version: 1;
  kind: "authenticated_login_observed_v1";
  loginEntryUrl: string;
  observedUrl: string;
  observedAt: string;
  formSelector: string;
  formAction: string;
  identifierSelector: string;
  identifierKind: "email" | "username" | "username_or_email";
  passwordSelector: string;
  submitSelector: string;
}

export interface LoginContractBackfillState {
  version: 1;
  cursor: string;
  processedCandidates: number;
  observedCandidates: number;
  persistedContracts: number;
  skipped: Record<LoginContractBackfillSkipReason, number>;
  errors: number;
  completed: boolean;
  updatedAt: string;
}

export interface LoginContractBackfillPlan {
  eligible: number;
  remainingEligible: number;
  planned: LoginContractBackfillPreparation[];
  nextCursor: string | null;
  completeAfterPlan: boolean;
}

/**
 * This lane is intentionally limited to candidates already in testing: it
 * documents the local login form needed to confirm a registration outcome.
 * It never derives a /login route from a hostname. A stored login entry is
 * preferred; the observed registration entry is only a GET-only fallback for
 * pages that render their login form alongside registration.
 */
export function prepareLoginContractBackfillCandidate(
  candidate: LoginContractBackfillCandidate
): LoginContractBackfillPreparation | null {
  if (candidate.status !== "testing") return null;
  const analysis = record(candidate.analysis);
  const map = record(analysis?.registrationMap);
  if (!analysis || !map || record(map.authenticatedLogin)) return null;
  const candidateUrl = publicHttpUrl(candidate.url);
  if (!candidateUrl) return null;
  const loginEntryUrl = loginEntryUrlFor(map, candidateUrl);
  if (!loginEntryUrl) return null;
  return {
    candidateId: candidate.id,
    domain: normalizeDomain(candidate.domain),
    candidateUrl: candidateUrl.toString(),
    loginEntryUrl,
    analysis,
    updatedAt: candidate.updatedAt
  };
}

export function planLoginContractBackfill(
  candidates: LoginContractBackfillCandidate[],
  options: { cursor?: string; maxCandidates: number }
): LoginContractBackfillPlan {
  const eligible = candidates
    .map(prepareLoginContractBackfillCandidate)
    .filter((entry): entry is LoginContractBackfillPreparation => Boolean(entry))
    .sort((left, right) => left.candidateId.localeCompare(right.candidateId));
  const remaining = eligible.filter((entry) => !options.cursor || entry.candidateId > options.cursor);
  const planned = remaining.slice(0, Math.max(0, options.maxCandidates));
  return {
    eligible: eligible.length,
    remainingEligible: remaining.length,
    planned,
    nextCursor: planned.at(-1)?.candidateId ?? options.cursor ?? null,
    completeAfterPlan: planned.length === remaining.length
  };
}

/**
 * Promotes an observation only after proving one local credential form. The
 * caller may later decide whether a fresh assigned-credential check is
 * appropriate; this classifier never grants that authority.
 */
export function classifyAuthenticatedLoginObservation(
  preparation: Pick<LoginContractBackfillPreparation, "loginEntryUrl">,
  observation: AuthenticatedLoginObservation,
  now = new Date()
): { contract: ExactAuthenticatedLoginContract | null; reason: LoginContractBackfillSkipReason | null } {
  const observedAt = recentIso(observation.observedAt, now);
  if (!observedAt) return { contract: null, reason: "invalid" };
  const loginEntry = publicHttpUrl(preparation.loginEntryUrl);
  const observed = publicHttpUrl(observation.observedUrl);
  if (!loginEntry || !observed) return { contract: null, reason: "invalid" };
  if (loginEntry.origin !== observed.origin) return { contract: null, reason: "redirect_cross_origin" };
  if (observation.captchaDetected || observation.botChallengeDetected) return { contract: null, reason: "captcha_or_bot" };
  if (observation.ssoDetected || observation.externalFormActionDetected || !observation.formActionSameOrigin) {
    return { contract: null, reason: "sso_or_external" };
  }
  if (observation.unsupportedRequiredClipAount !== 0) return { contract: null, reason: "unsupported_required_control" };

  const formId = stableIdentifier(observation.formId);
  const formAction = sameOriginAction(observation.formAction, observed);
  const identifierSelector = exactInputSelector(observation.identifierSelector);
  const passwordSelector = exactInputSelector(observation.passwordSelector);
  const submitSelector = exactSubmitSelector(observation.submitSelector, formId);
  if (
    observation.formCount !== 1 || !formId || !formAction || !identifierSelector || !observation.identifierKind ||
    !passwordSelector || !submitSelector || observation.submitCount !== 1
  ) return { contract: null, reason: "no_exact_login_form" };

  return {
    reason: null,
    contract: {
      version: 1,
      kind: "authenticated_login_observed_v1",
      loginEntryUrl: canonicalUrl(loginEntry),
      observedUrl: canonicalUrl(observed),
      observedAt: observedAt.toISOString(),
      formSelector: `form#${formId}`,
      formAction,
      identifierSelector,
      identifierKind: observation.identifierKind,
      passwordSelector,
      submitSelector
    }
  };
}

export function buildAuthenticatedLoginContract(
  preparation: Pick<LoginContractBackfillPreparation, "loginEntryUrl">,
  observation: AuthenticatedLoginObservation,
  now = new Date()
) {
  return classifyAuthenticatedLoginObservation(preparation, observation, now).contract;
}

/**
 * Persists only immutable GET-only form evidence. In particular, it does not
 * add a scenario, permission evidence, credentials, CAPTCHA data, queue job,
 * or any capability claim.
 */
export function mergeAuthenticatedLoginContract(
  analysis: Record<string, unknown>,
  contract: ExactAuthenticatedLoginContract
) {
  const map = record(analysis.registrationMap);
  if (!map || record(map.authenticatedLogin)) return null;
  return {
    ...analysis,
    registrationMap: {
      ...map,
      authenticatedLogin: contract
    }
  };
}

export function advanceLoginContractBackfillState(input: {
  previous: LoginContractBackfillState | null;
  cursor: string;
  processed: number;
  observed: number;
  persisted: number;
  skipped: Partial<Record<LoginContractBackfillSkipReason, number>>;
  errors: number;
  completed: boolean;
  updatedAt?: string;
}): LoginContractBackfillState {
  const skipped = emptySkips();
  for (const source of [input.previous?.skipped, input.skipped]) {
    for (const reason of Object.keys(skipped) as LoginContractBackfillSkipReason[]) {
      skipped[reason] += nonNegative(source?.[reason]);
    }
  }
  return {
    version: 1,
    cursor: input.cursor,
    processedCandidates: (input.previous?.processedCandidates ?? 0) + nonNegative(input.processed),
    observedCandidates: (input.previous?.observedCandidates ?? 0) + nonNegative(input.observed),
    persistedContracts: (input.previous?.persistedContracts ?? 0) + nonNegative(input.persisted),
    skipped,
    errors: (input.previous?.errors ?? 0) + nonNegative(input.errors),
    completed: input.completed,
    updatedAt: input.updatedAt ?? new Date().toISOString()
  };
}

function loginEntryUrlFor(map: Record<string, unknown>, candidateUrl: URL) {
  const extended = record(map.extendedRegistration);
  const direct = [map.loginUrl, extended?.loginUrl]
    .map(stringValue)
    .find((value) => value && sameCandidateHost(value, candidateUrl));
  if (direct) return canonicalUrl(publicHttpUrl(direct)!);

  for (const entry of array(map.discoveredEntryLinks).map(record)) {
    const url = stringValue(entry?.url);
    if (!url || !sameCandidateHost(url, candidateUrl)) continue;
    const evidence = stringValue(entry?.evidence) ?? "";
    if (isLoginEntry(url, evidence)) return canonicalUrl(publicHttpUrl(url)!);
  }
  const registrationEntry = stringValue(map.registrationUrl);
  return registrationEntry && sameCandidateHost(registrationEntry, candidateUrl)
    ? canonicalUrl(publicHttpUrl(registrationEntry)!)
    : null;
}

function isLoginEntry(urlInput: string, evidence: string) {
  const url = publicHttpUrl(urlInput);
  if (!url) return false;
  const route = `${url.pathname}${url.search}`.toLowerCase();
  return /(?:^|[/?&=._-])(?:login|log-in|logon|signin|sign-in|authenticate|auth|logging)(?:$|[/?&=._-])/.test(route) ||
    /(?:log[ -]?in|sign[ -]?in|auth(?:enticate|entication)?)/i.test(evidence);
}

function sameCandidateHost(input: string, candidateUrl: URL) {
  const url = publicHttpUrl(input);
  return Boolean(url && normalizeDomain(url.hostname) === normalizeDomain(candidateUrl.hostname));
}

function sameOriginAction(input: string | null, observed: URL) {
  const action = input ? publicHttpUrl(input) : null;
  if (!action || action.origin !== observed.origin) return null;
  return canonicalUrl(action);
}

function exactInputSelector(input: string | null) {
  return input && /^input#[A-Za-z][A-Za-z0-9_-]{0,80}$/.test(input) ? input : null;
}

function exactSubmitSelector(input: string | null, formId: string | null) {
  if (!input || !formId) return null;
  const formPrefix = `form#${formId} `;
  return input === `${formPrefix}button[type='submit']` || input === `${formPrefix}input[type='submit']` ||
    /^#[A-Za-z][A-Za-z0-9_-]{0,80}$/.test(input) ? input : null;
}

function stableIdentifier(input: string | null) {
  return input && /^[A-Za-z][A-Za-z0-9_-]{0,80}$/.test(input) ? input : null;
}

function recentIso(input: string, now: Date) {
  const value = new Date(input);
  const age = now.getTime() - value.getTime();
  return Number.isFinite(value.getTime()) && age >= 0 && age <= CONTRACT_MAX_AGE_MS ? value : null;
}

function canonicalUrl(url: URL) {
  const next = new URL(url.toString());
  next.hash = "";
  return next.toString();
}

function publicHttpUrl(input: string) {
  try {
    const url = new URL(input);
    return ["http:", "https:"].includes(url.protocol) && Boolean(url.hostname) && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

function emptySkips(): Record<LoginContractBackfillSkipReason, number> {
  return {
    no_exact_login_form: 0,
    captcha_or_bot: 0,
    sso_or_external: 0,
    redirect_cross_origin: 0,
    unsupported_required_control: 0,
    http_status: 0,
    navigation_timeout: 0,
    navigation_error: 0,
    invalid: 0
  };
}

function record(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}

function array(input: unknown) { return Array.isArray(input) ? input : []; }
function stringValue(input: unknown) { return typeof input === "string" && input.trim() ? input.trim() : null; }
function nonNegative(input: unknown) { return Number.isInteger(input) && Number(input) >= 0 ? Number(input) : 0; }
