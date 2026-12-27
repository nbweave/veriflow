import { createHash } from "node:crypto";
import type { RegisteredProfilePublicObservation } from "./browser-registered-profile-public-reverifier";
import { buildSiteObservationAppendData, type SiteObservationAppendData } from "./site-observation";

export const REGISTERED_PROFILE_PUBLIC_REVERIFICATION_STAGE = "registered_profile_public_reverification";
export const REGISTERED_PROFILE_PUBLIC_REVERIFICATION_ANALYZER = "registered-profile-public-reverifier-v1";
export const REGISTERED_PROFILE_PUBLIC_REVERIFICATION_EVIDENCE_VERSION = "registered-profile-target-visibility-v1";

export interface RegisteredProfilePublicReverificationObservationInput {
  siteId?: string | null;
  candidateId: string;
  profileUrl: string;
  observation: RegisteredProfilePublicObservation | null;
  reason: string | null;
}

/**
 * Only a redacted append-only observation is written.  The target URL is used
 * transiently inside Chromium for the comparison and is never persisted,
 * hashed, logged, or returned by this boundary.
 */
export function buildRegisteredProfilePublicReverificationObservation(
  input: RegisteredProfilePublicReverificationObservationInput
): SiteObservationAppendData {
  const targetUrlVisible = input.observation?.targetUrlVisible ?? null;
  const facts = {
    lane: "explicit_registered_profile_public_reverification",
    targetUrlVisible,
    visibleTargetLinkCount: boundedCount(input.observation?.visibleTargetLinkCount),
    visibleTargetText: input.observation?.visibleTargetText ?? null,
    httpStatus: boundedHttpStatus(input.observation?.httpStatus),
    freshAnonymousContext: true,
    navigation: "get_head_only",
    formFills: 0,
    formSubmissions: 0,
    loginAttempts: 0,
    registrationAttempts: 0,
    captchaProviderCalls: 0,
    jobsQueued: 0,
    placementsCreated: 0
  };
  return buildSiteObservationAppendData({
    siteId: input.siteId,
    candidateId: input.candidateId,
    stage: REGISTERED_PROFILE_PUBLIC_REVERIFICATION_STAGE,
    outcome: targetUrlVisible === true
      ? "target_url_visible"
      : targetUrlVisible === false
        ? "target_url_not_visible"
        : "profile_not_observed",
    reason: boundedReason(input.reason),
    observedAt: input.observation?.observedAt,
    analyzerVersion: REGISTERED_PROFILE_PUBLIC_REVERIFICATION_ANALYZER,
    sourceUrl: canonicalAuditUrl(input.profileUrl),
    finalUrl: input.observation?.observedUrl ? canonicalAuditUrl(input.observation.observedUrl) : null,
    evidenceVersion: REGISTERED_PROFILE_PUBLIC_REVERIFICATION_EVIDENCE_VERSION,
    observationHash: `sha256:${createHash("sha256").update(JSON.stringify(facts)).digest("hex")}`,
    facts
  });
}

function boundedCount(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 10_000 ? value : null;
}

function boundedHttpStatus(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 100 && value <= 599 ? value : null;
}

function boundedReason(value: string | null) {
  return value && /^[a-z][a-z0-9_]{0,80}$/.test(value) ? value : null;
}

/** Retain only the route; OAuth/return parameters and fragments are opaque. */
function canonicalAuditUrl(value: string) {
  try {
    const parsed = new URL(value);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return value;
  }
}
