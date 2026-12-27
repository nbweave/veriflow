import type { AuthenticatedLoginObservation } from "./login-contract-backfill";
import {
  buildSiteObservationAppendData,
  safeRegistrationObservationEvidence,
  type SiteObservationAppendData
} from "./site-observation";

export const AUTHENTICATED_LOGIN_CONTRACT_AUDIT_STAGE = "authenticated_login_contract_audit";
export const AUTHENTICATED_LOGIN_CONTRACT_AUDIT_ANALYZER = "authenticated-login-contract-backfill-v1";

export interface AuthenticatedLoginContractAuditInput {
  siteId?: string | null;
  candidateId: string;
  sourceUrl: string;
  observation: AuthenticatedLoginObservation | null;
  exactContractProved: boolean;
  /** A short typed classifier reason, never an exception or page text. */
  reason: string | null;
  analysisPersisted: boolean;
}

/**
 * Produces one append-only, redacted record for every inspected target. Raw
 * DOM, field selectors, URLs other than finalUrl, credentials, and CAPTCHA
 * details stay out of the observation. The reusable safe evidence helper
 * supplies only counts, challenge booleans, and a structural hash.
 */
export function buildAuthenticatedLoginContractAuditObservation(
  input: AuthenticatedLoginContractAuditInput
): SiteObservationAppendData {
  const evidence = input.observation ? safeRegistrationObservationEvidence(loginShapeForEvidence(input.observation)) : null;
  return buildSiteObservationAppendData({
    siteId: input.siteId,
    candidateId: input.candidateId,
    stage: AUTHENTICATED_LOGIN_CONTRACT_AUDIT_STAGE,
    outcome: input.exactContractProved ? "exact_contract_proved" : "exact_contract_not_proved",
    reason: boundedReason(input.reason),
    observedAt: input.observation?.observedAt,
    analyzerVersion: AUTHENTICATED_LOGIN_CONTRACT_AUDIT_ANALYZER,
    sourceUrl: canonicalAuditUrl(input.sourceUrl),
    finalUrl: input.observation?.observedUrl ? canonicalAuditUrl(input.observation.observedUrl) : null,
    evidenceVersion: evidence?.evidenceVersion,
    formCount: evidence?.formCount,
    fieldCount: evidence?.fieldCount,
    fieldCounts: evidence?.fieldCounts,
    observationHash: evidence?.observationHash,
    facts: {
      audit: "authenticated_login_contract",
      exactContractProved: input.exactContractProved,
      analysisPersisted: input.analysisPersisted,
      captchaDetected: evidence?.captchaDetected ?? null,
      botChallengeDetected: evidence?.botChallengeDetected ?? null,
      formActionSameOrigin: input.observation?.formActionSameOrigin ?? null,
      hasSingleSubmit: input.observation ? input.observation.submitCount === 1 : null,
      ssoDetected: input.observation?.ssoDetected ?? null,
      externalFormActionDetected: input.observation?.externalFormActionDetected ?? null
    }
  });
}

function loginShapeForEvidence(observation: AuthenticatedLoginObservation) {
  return {
    formCount: observation.formCount,
    passwordSelector: observation.passwordSelector,
    ...(observation.identifierKind === "email"
      ? { emailSelector: observation.identifierSelector }
      : { usernameSelector: observation.identifierSelector }),
    captchaDetected: observation.captchaDetected,
    botChallengeDetected: observation.botChallengeDetected
  };
}

function boundedReason(value: string | null) {
  return value && /^[a-z][a-z0-9_]{0,80}$/.test(value) ? value : null;
}

/**
 * Observations are immutable, so OAuth callback query parameters (especially
 * opaque `state` values) must never enter them. The target route is enough for
 * clustering and diagnosis; preserve only its origin and path.
 */
function canonicalAuditUrl(value: string): string {
  try {
    const parsed = new URL(value);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    // Keep the shared SiteObservation URL validation and its error semantics.
    return value;
  }
}
