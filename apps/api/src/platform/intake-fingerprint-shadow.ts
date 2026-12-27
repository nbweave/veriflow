import { Injectable } from "@nestjs/common";
import { PlatformFlagsService } from "./platform-flags";
import { normalizeInteractionFingerprint, type InteractionFingerprint } from "./platform-domain";

/** Read-only bridge for Phase 1; callers may store its result only in the new pipeline. */
export function intakeAnalysisToFingerprintDraft(analysis: unknown): InteractionFingerprint {
  const source = analysis && typeof analysis === "object" ? analysis as Record<string, unknown> : {};
  const registrationMap = source.registrationMap && typeof source.registrationMap === "object" ? source.registrationMap as Record<string, unknown> : {};
  const stringArray = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  const path = (value: unknown) => typeof value === "string" && value.startsWith("/") ? value : undefined;
  return normalizeInteractionFingerprint({
    registrationKind: source.magicLink === true ? "magic_link" : source.emailOtp === true ? "email_otp" : source.socialAuth === true ? "social_auth" : "email_password",
    placementKind: source.placementKind === "business_listing" || source.placementKind === "company_profile" || source.placementKind === "directory_submission" ? source.placementKind : "user_profile",
    publicationKind: source.moderated === true ? "moderated" : "unknown",
    detectedPaths: { register: path(registrationMap.registrationUrl), login: path(registrationMap.loginUrl), placement: path(source.placementUrl) },
    formSignature: stringArray(registrationMap.fields && typeof registrationMap.fields === "object" ? Object.keys(registrationMap.fields as Record<string, unknown>) : []),
    authMarkers: stringArray(source.authMarkers), frameworkHints: stringArray(source.frameworkHints), networkHints: stringArray(source.networkHints)
  });
}

@Injectable()
export class IntakeFingerprintShadowService {
  constructor(private readonly flags: PlatformFlagsService) {}
  translate(analysis: unknown) { return this.flags.enabled("NEW_PLATFORM_PIPELINE") ? intakeAnalysisToFingerprintDraft(analysis) : null; }
}
