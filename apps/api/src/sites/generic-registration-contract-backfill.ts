import { normalizeDomain } from "@veriflow/shared";

const CONTRACT_MAX_AGE_MS = 5 * 60_000;
export const GENERIC_CAPTCHA_REPAIR_STATUS = "testing";

export type GenericContractBackfillSkipReason =
  | "no_exact_registration_form"
  | "bot_wall"
  | "captcha_unknown"
  | "captcha_not_confirmed"
  | "unsupported_required_control"
  | "redirect_not_registration"
  | "public_surface_missing"
  | "invalid";

export interface GenericContractBackfillCandidate {
  id: string;
  domain: string;
  url: string;
  status: string;
  analysis: unknown;
  updatedAt: Date;
}

export interface GenericContractBackfillPreparation {
  candidateId: string;
  domain: string;
  candidateUrl: string;
  registrationUrl: string;
  analysis: Record<string, unknown>;
  updatedAt: Date;
}

/**
 * These are immutable facts from a GET-only page observation. They do not
 * contain credentials, cookies, CAPTCHA tokens, or placement instructions.
 */
export type GenericTokenCaptchaKind =
  | "turnstile"
  | "recaptcha_v2"
  | "recaptcha_v2_enterprise"
  | "recaptcha_v3"
  | "hcaptcha";

/**
 * A strictly non-secret structural fingerprint for an untyped CAPTCHA page.
 * It is diagnostic evidence only: it cannot identify a widget, produce a
 * provider request, or be promoted into an executable CAPTCHA contract.
 */
export interface GenericCaptchaDiagnosticFingerprint {
  turnstileWidgetCount: number;
  recaptchaWidgetCount: number;
  hcaptchaWidgetCount: number;
  recaptchaRenderScriptCount: number;
  recaptchaEnterpriseScriptCount: number;
  recaptchaResponseFieldCount: number;
  hcaptchaResponseFieldCount: number;
  turnstileResponseFieldCount: number;
  captchaIframeCount: number;
  captchaImageCount: number;
  dataSitekeyElementCount: number;
  hasCaptchaIframe: boolean;
  hasCaptchaImage: boolean;
  hasDataSitekey: boolean;
  /**
   * Gate facts for the one-widget path. These are intentionally only
   * booleans/counts: they do not retain a selector, key, token, DOM or URL.
   */
  singleTokenWidgetInForm: boolean;
  singleTokenWidgetSiteKeyFormatValid: boolean;
  singleTokenWidgetResponseFieldCount: number;
  singleTokenWidgetHasUnexpectedCaptchaEvidenceInForm: boolean;
  singleTokenWidgetHasStableFormId: boolean;
}

/**
 * A token widget is executable only when the GET-only observer can bind it to
 * the single exact registration form. `unknown` deliberately retains no
 * selector or sitekey: it cannot be upgraded into a provider task later.
 */
export type GenericCaptchaObservation =
  | { kind: "none" }
  | { kind: "bot_wall" }
  | {
      kind: "unknown";
      /**
       * Kept optional for historical observations. Fresh browser results
       * always include the count/boolean-only diagnostic fingerprint.
       */
      diagnostic?: GenericCaptchaDiagnosticFingerprint;
    }
  | {
      kind: GenericTokenCaptchaKind;
      siteKey: string;
      siteKeySelector: string;
      responseSelector: string;
      formHash: string;
      action?: string;
      enterprise?: true;
    };

export interface GenericRegistrationObservation {
  observedUrl: string;
  observedAt: string;
  formCount: number;
  formId: string | null;
  /**
   * Present only when the observed registration form has no stable id and
   * its stable name is unique among every form in the document.
   */
  formName: string | null;
  formAction: string | null;
  emailSelector: string | null;
  passwordSelector: string | null;
  passwordConfirmationSelector: string | null;
  usernameSelector: string | null;
  requiredCheckboxSelectors?: string[];
  submitSelector: string | null;
  submitCount: number;
  unsupportedRequiredClipAount: number;
  /** Exact token-widget facts, or a distinct bot-wall/unknown result. */
  captcha: GenericCaptchaObservation;
  publicSurfaceExampleUrl: string | null;
}

interface GenericExactRegistrationContractBase {
  version: 1;
  registrationUrl: string;
  observedUrl: string;
  observedAt: string;
  formSelector: string;
  formAction: string;
  emailSelector: string;
  passwordSelector: string;
  passwordConfirmationSelector: string | null;
  usernameSelector: string | null;
  requiredCheckboxSelectors?: string[];
  submitSelector: string;
  publicSurfaceExampleUrl: string;
}

/** Exact registration evidence with no token challenge on the observed page. */
export interface GenericExactRegistrationContract extends GenericExactRegistrationContractBase {
  kind: "generic_exact_registration_observed_v1";
  captcha: "not_required";
}

/**
 * Exact GET-only evidence for a form that requires CAPTCHA. This is a record
 * for a future dedicated CAPTCHA lane, not an executable registration
 * adapter. `registration-probe.ts` refuses to compile it into browser steps.
 */
export interface GenericCaptchaDeferredRegistrationContract extends GenericExactRegistrationContractBase {
  kind: "generic_exact_registration_captcha_required_v1";
  captcha: "required";
}

/**
 * Structural, non-secret facts for one exact token CAPTCHA on the observed
 * registration form. The value intentionally excludes HTML, cookies, browser
 * state, provider tokens and target-placement data.
 */
export interface GenericExactTokenCaptchaContract {
  version: 1;
  kind: GenericTokenCaptchaKind;
  siteKey: string;
  siteKeySelector: string;
  responseSelector: string;
  observedAt: string;
  formHash: string;
  action?: string;
  enterprise?: true;
}

/**
 * Unlike the legacy v1 deferred record, v2 contains an exact, typed widget
 * contract and is the only generic CAPTCHA record eligible for compilation.
 */
export interface GenericExactTokenCaptchaRegistrationContract extends GenericExactRegistrationContractBase {
  kind: "generic_exact_registration_token_captcha_v2";
  captcha: "required";
  tokenCaptcha: GenericExactTokenCaptchaContract;
}

export type GenericObservedRegistrationContract =
  | GenericExactRegistrationContract
  | GenericCaptchaDeferredRegistrationContract
  | GenericExactTokenCaptchaRegistrationContract;

export interface GenericContractBackfillState {
  version: 1;
  cursor: string;
  processedCandidates: number;
  observedCandidates: number;
  persistedContracts: number;
  skipped: Record<GenericContractBackfillSkipReason, number>;
  errors: number;
  completed: boolean;
  updatedAt: string;
}

export interface GenericContractBackfillPlan {
  eligible: number;
  remainingEligible: number;
  planned: GenericContractBackfillPreparation[];
  nextCursor: string | null;
  completeAfterPlan: boolean;
}

/**
 * This intentionally targets only the residual generic family. Known product
 * families have narrower observers/adapters and are never reinterpreted as a
 * generic form simply because their source page changed.
 */
export function prepareGenericContractBackfillCandidate(
  candidate: GenericContractBackfillCandidate
): GenericContractBackfillPreparation | null {
  if (candidate.status !== "added") return null;
  const analysis = record(candidate.analysis);
  const map = record(analysis?.registrationMap);
  if (!analysis || !map || map.mode !== "registration" ||
    record(analysis.registrationProbe) || record(map.genericExactRegistration) ||
    record(map.extendedRegistration) || record(map.hcaptcha)) return null;
  // Historical intake may conflate a token CAPTCHA and a bot wall. Re-observe
  // both from the exact form rather than trusting that coarse initial signal.
  if (hasKnownFamilyMarker(analysis, map)) return null;
  const registrationUrl = publicSameCandidateHostUrl(stringValue(map.registrationUrl), candidate.url);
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
 * A deliberately narrow repair path for a manually selected cohort already
 * in `testing`. It is never used by the residual `added` backfill and does
 * not replace an existing non-CAPTCHA or family contract.
 */
export function prepareGenericCaptchaRepairCandidate(
  candidate: GenericContractBackfillCandidate
): GenericContractBackfillPreparation | null {
  if (candidate.status !== GENERIC_CAPTCHA_REPAIR_STATUS) return null;
  const analysis = record(candidate.analysis);
  const map = record(analysis?.registrationMap);
  if (
    !analysis ||
    !map ||
    map.mode !== "registration" ||
    !isAbsentOrHistoricalFailedRegistrationProbe(analysis.registrationProbe) ||
    hasStoredValue(map.extendedRegistration) ||
    hasStoredValue(map.hcaptcha)
  ) return null;

  const currentGeneric = map.genericExactRegistration;
  // An absent generic record is repairable because the historical 94-row
  // cohort predates it. A stored record must be exactly the old data-only
  // CAPTCHA v1; any other value is evidence we must preserve.
  if (hasStoredValue(currentGeneric) && !isGenericCaptchaDeferredRegistrationContract(currentGeneric)) return null;
  if (hasKnownFamilyMarker(analysis, map)) return null;
  const registrationUrl = publicSameCandidateHostUrl(stringValue(map.registrationUrl), candidate.url);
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

export function planGenericContractBackfill(
  candidates: GenericContractBackfillCandidate[],
  options: { cursor?: string; maxCandidates: number }
): GenericContractBackfillPlan {
  const eligible = candidates
    .map(prepareGenericContractBackfillCandidate)
    .filter((entry): entry is GenericContractBackfillPreparation => Boolean(entry))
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
 * The caller supplies an already bounded candidate list (from explicit IDs).
 * This planner intentionally has no status expansion and no family fallback.
 */
export function planGenericCaptchaRepairBackfill(
  candidates: GenericContractBackfillCandidate[],
  options: { cursor?: string; maxCandidates: number }
): GenericContractBackfillPlan {
  const eligible = candidates
    .map(prepareGenericCaptchaRepairCandidate)
    .filter((entry): entry is GenericContractBackfillPreparation => Boolean(entry))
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

export function classifyGenericRegistrationObservation(
  preparation: Pick<GenericContractBackfillPreparation, "registrationUrl">,
  observation: GenericRegistrationObservation,
  now = new Date()
): { contract: GenericObservedRegistrationContract | null; reason: GenericContractBackfillSkipReason | null } {
  const observedAt = recentIso(observation.observedAt, now);
  if (!observedAt) return { contract: null, reason: "invalid" };
  if (!sameRegistrationUrl(preparation.registrationUrl, observation.observedUrl)) {
    return { contract: null, reason: "redirect_not_registration" };
  }
  // A bot wall and an untyped CAPTCHA are intentionally different outcomes:
  // neither may become a provider task, but reporting must not pretend they
  // are the same recoverable state.
  if (observation.captcha.kind === "bot_wall") return { contract: null, reason: "bot_wall" };
  if (observation.captcha.kind === "unknown") return { contract: null, reason: "captcha_unknown" };
  if (observation.unsupportedRequiredClipAount !== 0) {
    return { contract: null, reason: "unsupported_required_control" };
  }
  const formSelector = exactFormSelector(observation.formId, observation.formName);
  const formAction = exactSameOriginAction(observation.formAction, preparation.registrationUrl);
  const emailSelector = exactInputSelector(observation.emailSelector);
  const passwordSelector = exactInputSelector(observation.passwordSelector);
  const confirmationSelector = optionalInputSelector(observation.passwordConfirmationSelector);
  const usernameSelector = optionalInputSelector(observation.usernameSelector);
  const submitSelector = exactIdSelector(observation.submitSelector);
  const requiredCheckboxSelectors = exactRequiredCheckboxSelectors(observation.requiredCheckboxSelectors);
  if (
    observation.formCount !== 1 || !formSelector || !hasRegistrationIdentity(formSelector, formAction) ||
    !formAction || !emailSelector || !passwordSelector || !submitSelector || requiredCheckboxSelectors === null || observation.submitCount !== 1
  ) return { contract: null, reason: "no_exact_registration_form" };
  const publicSurface = publicSurfaceUrl(observation.publicSurfaceExampleUrl, preparation.registrationUrl);
  if (!publicSurface) return { contract: null, reason: "public_surface_missing" };
  const base: GenericExactRegistrationContractBase = {
    version: 1,
    registrationUrl: canonicalUrl(preparation.registrationUrl)!,
    observedUrl: canonicalUrl(observation.observedUrl)!,
    observedAt: observedAt.toISOString(),
    formSelector,
    formAction,
    emailSelector,
    passwordSelector,
    passwordConfirmationSelector: confirmationSelector,
    usernameSelector,
    ...(requiredCheckboxSelectors.length ? { requiredCheckboxSelectors } : {}),
    submitSelector,
    publicSurfaceExampleUrl: publicSurface
  };
  if (observation.captcha.kind === "none") {
    return {
      reason: null,
      contract: {
        ...base,
        kind: "generic_exact_registration_observed_v1",
        captcha: "not_required"
      }
    };
  }

  const tokenCaptcha = exactTokenCaptchaContract(observation.captcha, {
    formSelector: base.formSelector,
    observedAt: base.observedAt
  });
  if (!tokenCaptcha) return { contract: null, reason: "captcha_unknown" };
  return {
    reason: null,
    contract: {
      ...base,
      kind: "generic_exact_registration_token_captcha_v2",
      captcha: "required",
      tokenCaptcha
    }
  };
}

export function buildGenericExactRegistrationContract(
  preparation: Pick<GenericContractBackfillPreparation, "registrationUrl">,
  observation: GenericRegistrationObservation,
  now = new Date()
) {
  return classifyGenericRegistrationObservation(preparation, observation, now).contract;
}

/**
 * The merge writes only an observed form contract and the same detected map
 * fields the existing bounded generic probe already consumes. It never queues
 * a job, promotes a candidate, creates a permission, or writes a target URL.
 */
export function mergeGenericExactRegistrationContract(
  analysis: Record<string, unknown>,
  contract: GenericObservedRegistrationContract
) {
  const map = record(analysis.registrationMap);
  if (!map || record(map.genericExactRegistration) || record(analysis.registrationProbe)) return null;
  const fields = record(map.fields) ?? {};
  return {
    ...analysis,
    capabilities: {
      ...(record(analysis.capabilities) ?? {}),
      registrationFormDetected: true,
      captchaDetected: contract.captcha === "required",
      botChallengeDetected: false,
      unsupportedRequiredFieldDetected: false,
      profileUrlDetected: true
    },
    registrationMap: {
      ...map,
      mode: "registration",
      registrationUrl: contract.registrationUrl,
      fields: {
        ...fields,
        email: detectedField(contract.emailSelector, "email"),
        password: detectedField(contract.passwordSelector, "password"),
        ...(contract.passwordConfirmationSelector
          ? { passwordConfirmation: detectedField(contract.passwordConfirmationSelector, "password_confirmation") }
          : {}),
        ...(contract.usernameSelector ? { username: detectedField(contract.usernameSelector, "username") } : {})
      },
      requiredCheckboxes: array(contract.requiredCheckboxSelectors).map((selector) => ({
        selector,
        evidence: [formEvidence(contract.formSelector), "GET-only exact required registration checkbox observed"]
      })),
      blockers: mergeCaptchaBlocker(map.blockers, contract),
      submit: {
        selector: contract.submitSelector,
        evidence: [
          formEvidence(contract.formSelector),
          `form action=${contract.formAction}`,
          "GET-only generic exact registration form observed"
        ]
      },
      discoveredEntryLinks: dedupeEntries([
        ...array(map.discoveredEntryLinks),
        {
          url: contract.publicSurfaceExampleUrl,
          evidence: "GET-only same-origin public profile/content surface observed"
        }
      ]),
      genericExactRegistration: contract
    }
  };
}

/**
 * Writes a v2 token contract for the explicit testing repair cohort only.
 * It accepts no prior generic record or the legacy data-only CAPTCHA v1 and
 * leaves every other exact/family contract untouched by returning null.
 */
export function mergeGenericCaptchaRepairContract(
  analysis: Record<string, unknown>,
  contract: GenericExactTokenCaptchaRegistrationContract
) {
  const map = record(analysis.registrationMap);
  if (
    !map ||
    !isAbsentOrHistoricalFailedRegistrationProbe(analysis.registrationProbe) ||
    hasStoredValue(map.extendedRegistration) ||
    hasStoredValue(map.hcaptcha) ||
    !isGenericExactTokenCaptchaRegistrationContract(contract)
  ) return null;
  const currentGeneric = map.genericExactRegistration;
  if (hasStoredValue(currentGeneric) && !isGenericCaptchaDeferredRegistrationContract(currentGeneric)) return null;
  const { genericExactRegistration: _legacyCaptchaContract, ...repairMap } = map;
  // The residual generic merge rejects every stored probe. The explicitly
  // allowed historical `failed` record must remain audit evidence, though, so
  // remove it only while composing the new GET-only form contract and restore
  // it unchanged afterwards. `registered`, `queued`, and any unknown shape
  // are rejected by the guard above.
  const { registrationProbe, ...analysisWithoutProbe } = analysis;
  const merged = mergeGenericExactRegistrationContract(
    { ...analysisWithoutProbe, registrationMap: repairMap },
    contract
  );
  if (!merged) return null;
  return hasStoredValue(registrationProbe) ? { ...merged, registrationProbe } : merged;
}

/** Legacy v1 CAPTCHA observations deliberately remain data-only. */
export function isGenericCaptchaDeferredRegistrationContract(input: unknown) {
  const contract = record(input);
  return contract?.kind === "generic_exact_registration_captcha_required_v1" && contract.captcha === "required";
}

/**
 * The compiler uses this separately from the legacy deferred predicate so an
 * old broad `generic_*` record can never become executable by accident.
 */
export function isGenericExactTokenCaptchaRegistrationContract(input: unknown): input is GenericExactTokenCaptchaRegistrationContract {
  const contract = record(input);
  if (
    !contract ||
    contract.kind !== "generic_exact_registration_token_captcha_v2" ||
    contract.captcha !== "required"
  ) return false;
  const token = record(contract.tokenCaptcha);
  if (!token || token.version !== 1 || !isGenericTokenCaptchaKind(token.kind)) return false;
  return typeof token.siteKey === "string" &&
    typeof token.siteKeySelector === "string" &&
    typeof token.responseSelector === "string" &&
    typeof token.observedAt === "string" &&
    typeof token.formHash === "string" &&
    (contract.requiredCheckboxSelectors === undefined ||
      (Array.isArray(contract.requiredCheckboxSelectors) && contract.requiredCheckboxSelectors.every((selector) => typeof selector === "string")));
}

function exactTokenCaptchaContract(
  observation: Extract<GenericCaptchaObservation, { kind: GenericTokenCaptchaKind }>,
  input: { formSelector: string; observedAt: string }
): GenericExactTokenCaptchaContract | null {
  const kind = observation.kind;
  const siteKey = observation.siteKey.trim();
  const action = observation.action?.trim();
  const expected = expectedCaptchaSelectors(input.formSelector, kind);
  if (
    (!expected || expected.length === 0) ||
    !/^[A-Za-z0-9_-]{6,256}$/.test(siteKey) ||
    !expected.some((selectors) =>
      observation.siteKeySelector === selectors.siteKeySelector &&
      observation.responseSelector === selectors.responseSelector
    ) ||
    !/^[a-f0-9]{16}$/i.test(observation.formHash)
  ) return null;
  if (kind === "recaptcha_v3") {
    if (!action || !/^[A-Za-z0-9_.:-]{1,100}$/.test(action)) return null;
  } else if (action) return null;
  if (kind === "recaptcha_v2_enterprise") {
    if (observation.enterprise !== true) return null;
  } else if (kind === "recaptcha_v3") {
    // v3 may use the enterprise script, but action is still mandatory.
    if (observation.enterprise !== undefined && observation.enterprise !== true) return null;
  } else if (observation.enterprise !== undefined) return null;

  return {
    version: 1,
    kind,
    siteKey,
    siteKeySelector: observation.siteKeySelector,
    responseSelector: observation.responseSelector,
    observedAt: input.observedAt,
    formHash: observation.formHash,
    ...(action ? { action } : {}),
    ...(observation.enterprise === true ? { enterprise: true } : {})
  };
}

function expectedCaptchaSelectors(formSelector: string, kind: GenericTokenCaptchaKind) {
  if (!isExactFormSelector(formSelector)) return null;
  if (kind === "turnstile") {
    return [{
      siteKeySelector: `${formSelector} .cf-turnstile[data-sitekey]`,
      responseSelector: `${formSelector} input[name='cf-turnstile-response']`
    }, {
      siteKeySelector: `${formSelector} iframe[src*='turnstile'][src*='sitekey=']`,
      responseSelector: `${formSelector} input[name='cf-turnstile-response']`
    }];
  }
  if (kind === "hcaptcha") {
    return [{
      siteKeySelector: `${formSelector} .h-captcha[data-sitekey]`,
      responseSelector: `${formSelector} textarea[name='h-captcha-response']`
    }, {
      siteKeySelector: `${formSelector} iframe[src*='hcaptcha.com'][src*='sitekey=']`,
      responseSelector: `${formSelector} textarea[name='h-captcha-response']`
    }];
  }
  if (kind === "recaptcha_v3") {
    return [{
      siteKeySelector: "script[src*='recaptcha'][src*='render=']",
      responseSelector: `${formSelector} textarea[name='g-recaptcha-response']`
    }];
  }
  return [{
    siteKeySelector: `${formSelector} .g-recaptcha[data-sitekey]`,
    responseSelector: `${formSelector} textarea[name='g-recaptcha-response']`
  }, {
    siteKeySelector: `${formSelector} iframe[src*='recaptcha'][src*='anchor'][src*='k=']`,
    responseSelector: `${formSelector} textarea[name='g-recaptcha-response']`
  }];
}

function isGenericTokenCaptchaKind(input: unknown): input is GenericTokenCaptchaKind {
  return ["turnstile", "recaptcha_v2", "recaptcha_v2_enterprise", "recaptcha_v3", "hcaptcha"].includes(String(input));
}

export function advanceGenericContractBackfillState(input: {
  previous: GenericContractBackfillState | null;
  cursor: string;
  processed: number;
  observed: number;
  persisted: number;
  skipped: Partial<Record<GenericContractBackfillSkipReason, number>>;
  errors: number;
  completed: boolean;
  updatedAt?: string;
}): GenericContractBackfillState {
  const skipped = emptySkips();
  for (const source of [input.previous?.skipped, input.skipped]) {
    for (const reason of Object.keys(skipped) as GenericContractBackfillSkipReason[]) {
      skipped[reason] += nonNegative(source?.[reason]);
    }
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

function hasKnownFamilyMarker(analysis: Record<string, unknown>, map: Record<string, unknown>) {
  const admission = record(analysis.admission);
  const joined = [
    analysis.pageTitle, analysis.discoveryEngine, analysis.engine, analysis.platform,
    admission?.engine, admission?.family, map.engine, map.family, map.registrationUrl
  ].filter((value): value is string => typeof value === "string").join("\n").toLowerCase();
  return /\b(?:wordpress|buddypress|discourse|nodebb|phpbb|xenforo|smf|dle|data\s*life\s*engine|mybb|discuz|ossn|elgg|wowonder|sngine|socialengine|punbb)\b/.test(joined);
}

function publicSameCandidateHostUrl(input: string | null, candidateUrl: string) {
  const registration = exactUrl(input);
  const candidate = exactUrl(candidateUrl);
  if (!registration || !candidate || normalizeDomain(registration.hostname) !== normalizeDomain(candidate.hostname)) return null;
  return canonicalUrl(registration.toString());
}

function sameRegistrationUrl(left: string, right: string) {
  return canonicalUrl(left) === canonicalUrl(right);
}

function exactSameOriginAction(input: string | null, registrationUrl: string) {
  const action = exactUrl(input);
  const registration = exactUrl(registrationUrl);
  if (!action || !registration || action.origin !== registration.origin || action.hash || isAuthenticationRoute(action)) return null;
  return canonicalUrl(action.toString());
}

function hasRegistrationIdentity(formSelector: string, formAction: string | null) {
  const identifier = formSelector
    .replace(/^form#/, "")
    .replace(/^form\[name="([A-Za-z][A-Za-z0-9_-]{0,80})"\]$/, "$1")
    .toLowerCase();
  if (/(?:register|registration|signup|sign-up|join|create(?:-account)?)/.test(identifier)) return true;
  const action = exactUrl(formAction);
  return Boolean(action && /(?:^|\/)(?:register|registration|signup|sign-up|join|create-account)(?:\/|$)/i.test(action.pathname));
}

function isAuthenticationRoute(url: URL) {
  return /(?:^|\/)(?:login|log-in|signin|sign-in|oauth|authorize|password|reset)(?:\/|$)/i.test(url.pathname) ||
    /(?:^|[?&])(?:action|mode)=(?:login|signin|sign-in|auth)/i.test(url.search);
}

function publicSurfaceUrl(input: string | null, registrationUrl: string) {
  const value = exactUrl(input);
  const registration = exactUrl(registrationUrl);
  if (!value || !registration || value.origin !== registration.origin || value.hash || isAuthenticationRoute(value)) return null;
  const route = `${value.pathname}${value.search}`.toLowerCase();
  if (/(?:^|\/)(?:register|registration|signup|sign-up|join|create-account|admin|wp-admin)(?:\/|$)/.test(value.pathname.toLowerCase())) return null;
  if (!/(?:profile|member|user|author|people|community|blog|article|post|topic|forum|discussion|directory|listing|entry|story)/.test(route)) return null;
  return canonicalUrl(value.toString());
}

function exactInputSelector(input: string | null) {
  return input && isExactInputSelector(input) ? input : null;
}

function optionalInputSelector(input: string | null) {
  return input === null ? null : exactInputSelector(input);
}

function exactRequiredCheckboxSelectors(input: unknown) {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) return null;
  const selectors = input.map((selector) => typeof selector === "string" ? selector.trim() : "");
  return selectors.every((selector) => /^input\[name='[A-Za-z][A-Za-z0-9_-]{0,80}'\]$/.test(selector)) ? selectors : null;
}

function isExactInputSelector(input: string) {
  return /^input#[A-Za-z][A-Za-z0-9_-]{0,80}$/.test(input) ||
    /^input\[name='[A-Za-z][A-Za-z0-9_-]{0,80}'\]$/.test(input);
}

function exactIdSelector(input: string | null) {
  return input && /^#[A-Za-z][A-Za-z0-9_-]{0,80}$/.test(input) ? input : null;
}

function stableIdentifier(input: string | null) {
  return input && /^[A-Za-z][A-Za-z0-9_-]{0,80}$/.test(input) ? input : null;
}

/**
 * A form id is preferred. Name is admissible only when no stable id was
 * observed; the browser observer additionally proves that name is unique in
 * the document before it returns the value.
 */
function exactFormSelector(formId: string | null, formName: string | null) {
  const id = stableIdentifier(formId);
  if (id) return `form#${id}`;
  const name = stableIdentifier(formName);
  return name ? `form[name="${name}"]` : null;
}

function isExactFormSelector(input: string) {
  return /^form(?:#[A-Za-z][A-Za-z0-9_-]{0,80}|\[name="[A-Za-z][A-Za-z0-9_-]{0,80}"\])$/.test(input);
}

function formEvidence(formSelector: string) {
  const name = /^form\[name="([A-Za-z][A-Za-z0-9_-]{0,80})"\]$/.exec(formSelector)?.[1];
  return name ? `form name=${name}` : `form id=${formSelector.slice("form#".length)}`;
}

function exactUrl(input: string | null) {
  if (!input) return null;
  try {
    const url = new URL(input);
    return ["http:", "https:"].includes(url.protocol) && url.hostname && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

function canonicalUrl(input: string) {
  const url = exactUrl(input);
  if (!url) return null;
  url.hash = "";
  return url.toString();
}

function recentIso(input: string, now: Date) {
  const value = new Date(input);
  const age = now.getTime() - value.getTime();
  return Number.isFinite(value.getTime()) && age >= 0 && age <= CONTRACT_MAX_AGE_MS ? value : null;
}

function detectedField(selector: string, kind: string) {
  return { selector, source: "detected", evidence: [`GET-only exact generic ${kind} control observed`] };
}

function mergeCaptchaBlocker(input: unknown, contract: GenericObservedRegistrationContract) {
  const existing = array(input);
  if (contract.captcha !== "required") return existing;
  if (existing.some((entry) => record(entry)?.type === "captcha")) return existing;
  return [
    ...existing,
    {
      type: "captcha",
      severity: "manual_review",
      message: "GET-only exact generic registration CAPTCHA observed; explicit CAPTCHA lane required"
    }
  ];
}

function dedupeEntries(entries: unknown[]) {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    const value = record(entry);
    const url = stringValue(value?.url);
    if (!url || seen.has(url)) return false;
    seen.add(url);
    return true;
  });
}

function emptySkips(): Record<GenericContractBackfillSkipReason, number> {
  return {
    no_exact_registration_form: 0,
    bot_wall: 0,
    captcha_unknown: 0,
    captcha_not_confirmed: 0,
    unsupported_required_control: 0,
    redirect_not_registration: 0,
    public_surface_missing: 0,
    invalid: 0
  };
}

function nonNegative(input: unknown) {
  return Number.isInteger(input) && Number(input) >= 0 ? Number(input) : 0;
}

/**
 * A historic failed probe records no successful registration or queued action,
 * so a manually selected repair candidate may be re-observed with GET only.
 * Every other stored value is intentionally fail-closed.
 */
function isAbsentOrHistoricalFailedRegistrationProbe(input: unknown) {
  if (!hasStoredValue(input)) return true;
  return record(input)?.status === "failed";
}

function array(input: unknown) { return Array.isArray(input) ? input : []; }
function record(input: unknown): Record<string, unknown> | null { return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null; }
function stringValue(input: unknown) { return typeof input === "string" && input.trim() ? input.trim() : null; }
function hasStoredValue(input: unknown) { return input !== undefined && input !== null; }
