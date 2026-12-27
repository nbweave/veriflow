export type PlacementSuccessPolicy = "strict_public" | "persisted" | "prefer_public_fallback_persisted";

export type PlacementOutcome = "public_verified" | "persisted_profile" | "failed";
export type PlacementQuality = "public" | "profile_only" | "failed";

export type PlacementPersistenceStatus =
  | "not_attempted"
  | "save_failed"
  | "persisted"
  | "persisted_private_or_not_rendered";

export type PublicVisibilityStatus =
  | "not_checked"
  | "verified_public"
  | "not_publicly_rendered"
  | "verification_failed"
  | "unknown";

export const NON_PUBLIC_PLACEMENT_LINK_CLASS = "none_or_not_public";
export const NON_PUBLIC_PLACEMENT_REASON_PREFIX = "placement_persisted_profile_not_publicly_rendered";
export const LEGACY_NON_PUBLIC_PLACEMENT_REASON_PREFIX = "placement_persisted_private_or_not_rendered";

export function readPlacementSuccessPolicy(env: NodeJS.ProcessEnv = process.env): PlacementSuccessPolicy {
  const value = env.PLACEMENT_SUCCESS_POLICY?.trim();
  if (value === "persisted" || value === "prefer_public_fallback_persisted") return value;
  return "strict_public";
}

export function normalizePlacementPersistenceStatus(input: unknown): PlacementPersistenceStatus {
  return input === "save_failed" ||
    input === "persisted" ||
    input === "persisted_private_or_not_rendered"
    ? input
    : "not_attempted";
}

export function normalizePublicVisibilityStatus(input: unknown): PublicVisibilityStatus {
  return input === "verified_public" ||
    input === "not_publicly_rendered" ||
    input === "verification_failed" ||
    input === "unknown"
    ? input
    : "not_checked";
}

export function isPersistedPlacementStatus(status: PlacementPersistenceStatus | string | null | undefined) {
  return status === "persisted" || status === "persisted_private_or_not_rendered";
}

export function isUsablePublicLinkClass(value: string | null | undefined) {
  return ["strict_dofollow", "public_nofollow", "non_indexable"].includes(value ?? "");
}

export function allowsImmediatePersistedPlacement(policy: PlacementSuccessPolicy | null | undefined) {
  return policy === "persisted";
}

export function allowsPersistedFallbackPlacement(policy: PlacementSuccessPolicy | null | undefined) {
  return policy === "persisted" || policy === "prefer_public_fallback_persisted";
}

export function requiresPublicSurfaceExhaustion(policy: PlacementSuccessPolicy | null | undefined) {
  return policy === "prefer_public_fallback_persisted";
}

export function placementUsesPersistedProfileEvidence(input: {
  policy?: PlacementSuccessPolicy | null;
  placementOutcome?: string | null;
  fallbackUsed?: boolean | null;
  placementPersistenceStatus?: PlacementPersistenceStatus | string | null;
  publicVisibilityStatus?: PublicVisibilityStatus | string | null;
}) {
  if (!allowsPersistedFallbackPlacement(input.policy)) return false;
  if (!isPersistedPlacementStatus(input.placementPersistenceStatus)) return false;
  if (input.publicVisibilityStatus === "verified_public") return false;
  if (input.policy === "persisted") return true;
  return input.fallbackUsed === true && (
    input.placementOutcome === "persisted_profile" ||
    input.placementOutcome === "persisted_private"
  );
}

export const placementUsesPersistedPrivateEvidence = placementUsesPersistedProfileEvidence;

export function derivePlacementOutcome(input: {
  publicLinkClass?: string | null;
  placementPersistenceStatus?: PlacementPersistenceStatus | string | null;
  publicVisibilityStatus?: PublicVisibilityStatus | string | null;
}): PlacementOutcome {
  if (input.publicVisibilityStatus === "verified_public" || isUsablePublicLinkClass(input.publicLinkClass)) {
    return "public_verified";
  }
  if (isPersistedPlacementStatus(input.placementPersistenceStatus)) return "persisted_profile";
  return "failed";
}

export function placementQualityFromOutcome(outcome: PlacementOutcome): PlacementQuality {
  if (outcome === "public_verified") return "public";
  if (outcome === "persisted_profile") return "profile_only";
  return "failed";
}

export function nonPublicPlacementReason(input: {
  surfaceType?: string | null;
  fieldSelector?: string | null;
  publicVisibilityStatus?: PublicVisibilityStatus | string | null;
}) {
  return [
    NON_PUBLIC_PLACEMENT_REASON_PREFIX,
    `surface=${input.surfaceType?.trim() || "unknown"}`,
    `field=${input.fieldSelector?.trim() || "unknown"}`,
    `publicVisibility=${input.publicVisibilityStatus || "unknown"}`
  ].join("; ");
}

export function derivedPublicLinkClass(input: {
  publicLinkClass?: string | null;
  publicLinkReason?: string | null;
  publicVisibilityStatus?: string | null;
}) {
  if (input.publicLinkClass) return input.publicLinkClass;
  if (
    input.publicVisibilityStatus === "not_publicly_rendered" ||
    input.publicVisibilityStatus === "verification_failed" ||
    input.publicLinkReason?.startsWith(NON_PUBLIC_PLACEMENT_REASON_PREFIX) ||
    input.publicLinkReason?.startsWith(LEGACY_NON_PUBLIC_PLACEMENT_REASON_PREFIX)
  ) {
    return NON_PUBLIC_PLACEMENT_LINK_CLASS;
  }
  return null;
}
