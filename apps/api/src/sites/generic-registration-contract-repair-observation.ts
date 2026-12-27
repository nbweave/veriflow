import type {
  GenericCaptchaDiagnosticFingerprint,
  GenericRegistrationObservation
} from "./generic-registration-contract-backfill";
import {
  buildSiteObservationAppendData,
  safeRegistrationObservationEvidence,
  type SiteObservationAppendData
} from "./site-observation";

/**
 * Immutable audit trail for the deliberately opt-in testing CAPTCHA repair
 * lane. This records what a GET-only observer established, independently of
 * whether the candidate row could be updated in the same transaction.
 */
export const GENERIC_REGISTRATION_CONTRACT_REPAIR_OBSERVATION_STAGE = "generic_registration_captcha_repair";
export const GENERIC_REGISTRATION_CONTRACT_REPAIR_OBSERVATION_ANALYZER = "generic-registration-contract-backfill-v3";

export interface GenericRegistrationContractRepairObservationInput {
  siteId?: string | null;
  candidateId: string;
  sourceUrl: string;
  observation: GenericRegistrationObservation | null;
  exactTokenCaptchaContractProved: boolean;
  /** A bounded classifier reason only, never page text or an exception. */
  reason: string | null;
  analysisPersisted: boolean;
}

/**
 * Return insert-only data for `SiteObservation`. The safe evidence boundary
 * emits only counts, booleans and a structural digest. It never retains form
 * selectors, CAPTCHA site keys or response fields, page text, DOM or URL
 * query/hash values.
 */
export function buildGenericRegistrationContractRepairObservation(
  input: GenericRegistrationContractRepairObservationInput
): SiteObservationAppendData {
  const evidence = input.observation
    ? safeRegistrationObservationEvidence(shapeForEvidence(input.observation))
    : null;
  const captchaUnknownDiagnostic = input.observation
    ? safeCaptchaUnknownDiagnostic(input.observation)
    : null;
  return buildSiteObservationAppendData({
    siteId: input.siteId,
    candidateId: input.candidateId,
    stage: GENERIC_REGISTRATION_CONTRACT_REPAIR_OBSERVATION_STAGE,
    outcome: input.exactTokenCaptchaContractProved
      ? "exact_token_captcha_contract_proved"
      : "exact_token_captcha_contract_not_proved",
    reason: boundedReason(input.reason),
    observedAt: input.observation?.observedAt,
    analyzerVersion: GENERIC_REGISTRATION_CONTRACT_REPAIR_OBSERVATION_ANALYZER,
    sourceUrl: canonicalAuditUrl(input.sourceUrl),
    finalUrl: input.observation?.observedUrl ? canonicalAuditUrl(input.observation.observedUrl) : null,
    evidenceVersion: evidence?.evidenceVersion,
    formCount: evidence?.formCount,
    fieldCount: evidence?.fieldCount,
    fieldCounts: evidence?.fieldCounts,
    observationHash: evidence?.observationHash,
    facts: {
      repairLane: "explicit_testing_captcha",
      exactTokenCaptchaContractProved: input.exactTokenCaptchaContractProved,
      analysisPersisted: input.analysisPersisted,
      captchaDetected: evidence?.captchaDetected ?? null,
      botChallengeDetected: evidence?.botChallengeDetected ?? null,
      exactTokenCaptchaDetected: input.observation
        ? isExactTokenCaptcha(input.observation)
        : null,
      hasSingleRegistrationForm: input.observation
        ? input.observation.formCount === 1
        : null,
      hasSingleSubmit: input.observation
        ? input.observation.submitCount === 1
        : null,
      hasPublicSurfaceExample: input.observation
        ? Boolean(input.observation.publicSurfaceExampleUrl)
        : null,
      unsupportedRequiredClipAount: input.observation?.unsupportedRequiredClipAount ?? null,
      // The persistence boundary reselects every field so arbitrary browser
      // observations cannot smuggle selectors, keys, tokens, DOM or URLs into
      // the append-only audit record.
      captchaUnknownDiagnostic
    }
  });
}

function safeCaptchaUnknownDiagnostic(observation: GenericRegistrationObservation) {
  if (observation.captcha.kind !== "unknown" || !observation.captcha.diagnostic) return null;
  const diagnostic = observation.captcha.diagnostic;
  const count = (key: keyof GenericCaptchaDiagnosticFingerprint) => boundedDiagnosticCount(diagnostic[key]);
  const flag = (key: keyof GenericCaptchaDiagnosticFingerprint) => diagnostic[key] === true;
  return {
    turnstileWidgetCount: count("turnstileWidgetCount"),
    recaptchaWidgetCount: count("recaptchaWidgetCount"),
    hcaptchaWidgetCount: count("hcaptchaWidgetCount"),
    recaptchaRenderScriptCount: count("recaptchaRenderScriptCount"),
    recaptchaEnterpriseScriptCount: count("recaptchaEnterpriseScriptCount"),
    recaptchaResponseFieldCount: count("recaptchaResponseFieldCount"),
    hcaptchaResponseFieldCount: count("hcaptchaResponseFieldCount"),
    turnstileResponseFieldCount: count("turnstileResponseFieldCount"),
    captchaIframeCount: count("captchaIframeCount"),
    captchaImageCount: count("captchaImageCount"),
    dataSitekeyElementCount: count("dataSitekeyElementCount"),
    hasCaptchaIframe: flag("hasCaptchaIframe"),
    hasCaptchaImage: flag("hasCaptchaImage"),
    hasDataSitekey: flag("hasDataSitekey"),
    singleTokenWidgetInForm: flag("singleTokenWidgetInForm"),
    singleTokenWidgetSiteKeyFormatValid: flag("singleTokenWidgetSiteKeyFormatValid"),
    singleTokenWidgetResponseFieldCount: count("singleTokenWidgetResponseFieldCount"),
    singleTokenWidgetHasUnexpectedCaptchaEvidenceInForm: flag("singleTokenWidgetHasUnexpectedCaptchaEvidenceInForm"),
    singleTokenWidgetHasStableFormId: flag("singleTokenWidgetHasStableFormId")
  };
}

function boundedDiagnosticCount(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 10_000
    ? value
    : 0;
}

function shapeForEvidence(observation: GenericRegistrationObservation) {
  return {
    formCount: observation.formCount,
    emailSelector: observation.emailSelector,
    passwordSelector: observation.passwordSelector,
    passwordConfirmationSelector: observation.passwordConfirmationSelector,
    usernameSelector: observation.usernameSelector,
    captchaDetected: observation.captcha.kind !== "none",
    botChallengeDetected: observation.captcha.kind === "bot_wall"
  };
}

function isExactTokenCaptcha(observation: GenericRegistrationObservation) {
  return observation.captcha.kind !== "none" &&
    observation.captcha.kind !== "unknown" &&
    observation.captcha.kind !== "bot_wall";
}

function boundedReason(value: string | null) {
  return value && /^[a-z][a-z0-9_]{0,80}$/.test(value) ? value : null;
}

/** Keep the route for diagnostics but discard opaque return, CSRF and OAuth values. */
function canonicalAuditUrl(value: string): string {
  try {
    const parsed = new URL(value);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    // Preserve SiteObservation's URL validation and error semantics.
    return value;
  }
}
