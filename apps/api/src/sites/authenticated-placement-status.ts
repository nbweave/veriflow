import type { AuthenticatedPlacementCanaryMode } from "./authenticated-placement-canary";

export const AUTHENTICATED_PLACEMENT_PUBLIC_NOFOLLOW_MESSAGE =
  "Placed URL publicly renders the target link with nofollow/ugc/sponsored rel";
export const AUTHENTICATED_PLACEMENT_PUBLIC_TARGET_MISSING_MESSAGE =
  "Placed URL does not publicly render the target link";

export const AUTHENTICATED_PLACEMENT_RECOVERY_SITE_STATUSES = [
  "candidate",
  "active",
  "manual_review",
  "placement_only"
] as const;

export type AuthenticatedPlacementRecoverySiteStatus = (typeof AUTHENTICATED_PLACEMENT_RECOVERY_SITE_STATUSES)[number];

export function isAuthenticatedPlacementRecoverySiteStatus(status: string) {
  return (AUTHENTICATED_PLACEMENT_RECOVERY_SITE_STATUSES as readonly string[]).includes(status);
}

export function isAuthenticatedPlacementScenarioStatus(status: string) {
  return status === "candidate" || status === "active";
}

export function authenticatedPlacementKnownPublicBlockReason(
  site: { publicLinkClass: string | null; publicLinkSourceJobId?: string | null },
  canaryMode: string | null,
  sourceScenario?: {
    schema: unknown;
    lastSmokeJobId: string | null;
    lastSmokeStatus: string | null;
    lastSmokeMessage?: string | null;
    publicLinkClass?: string | null;
  } | null
) {
  const failedSurface = authenticatedPlacementFailedNonStrictEvidence(sourceScenario);
  if (failedSurface?.classification === "public_target_link_missing") {
    return failedSurface.mode === canaryMode
      ? `Known ${failedSurface.mode} surface does not publicly render the target link`
      : null;
  }
  return null;
}

export function authenticatedPlacementKnownUsableSurface(
  site: { publicLinkClass: string | null; publicLinkSourceJobId?: string | null },
  canaryMode: string | null,
  sourceScenario?: {
    schema: unknown;
    lastSmokeJobId: string | null;
    lastSmokeStatus: string | null;
    lastSmokeMessage?: string | null;
    publicLinkClass?: string | null;
  } | null
) {
  const failedSurface = authenticatedPlacementFailedNonStrictEvidence(sourceScenario);
  if (failedSurface && ["public_nofollow", "non_indexable"].includes(failedSurface.classification)) {
    return failedSurface.mode === canaryMode;
  }

  if (!["public_nofollow", "non_indexable"].includes(site.publicLinkClass ?? "")) return false;
  const sourceMode = authenticatedPlacementSourceCanaryMode(site, sourceScenario);
  if (sourceMode) return sourceMode === canaryMode;

  // Historical profile classifications predate the source-scenario marker.
  return ["profile", "dle_profile"].includes(canaryMode ?? "");
}

export function withAuthenticatedPlacementCanaryMode(
  schema: unknown,
  canaryMode: AuthenticatedPlacementCanaryMode
) {
  return {
    ...(readRecord(schema) ?? {}),
    authenticatedPlacementCanaryMode: canaryMode
  };
}

export function readAuthenticatedPlacementCanaryMode(schema: unknown): AuthenticatedPlacementCanaryMode | null {
  const record = readRecord(schema);
  const explicit = readCanaryMode(record?.authenticatedPlacementCanaryMode);
  if (explicit) return explicit;

  // Backward-compatible inference for content canaries created before the
  // explicit marker. This is intentionally narrow: a workbook URL alone is
  // not enough; the executed scenario itself must carry the read-blog recipe.
  const recipe = readRecord(record?.placementRecipe);
  const fingerprint = typeof recipe?.fingerprint === "string" ? recipe.fingerprint : "";
  const placementType = typeof recipe?.placementType === "string" ? recipe.placementType : "";
  const steps = Array.isArray(record?.steps) ? record.steps : [];
  const actions = new Set(steps.map((step) => readRecord(step)?.action).filter((action): action is string => typeof action === "string"));
  const hasExactMappedReadBlogExecution = actions.has("fillTinyMceEditor") &&
    actions.has("fillMappedReadBlogTags") &&
    actions.has("uploadNeutralReadBlogThumbnail");
  const hasLegacyFamilyExecution = fingerprint === "read_blog_family:content" &&
    placementType === "content" &&
    actions.has("followPlacementInstructions");
  if (hasExactMappedReadBlogExecution || hasLegacyFamilyExecution) {
    return "read_blog_content";
  }
  return null;
}

export function authenticatedPlacementSourceCanaryMode(
  site: { publicLinkSourceJobId?: string | null },
  sourceScenario?: {
    schema: unknown;
    lastSmokeJobId: string | null;
    lastSmokeStatus: string | null;
    lastSmokeMessage?: string | null;
    publicLinkClass?: string | null;
  } | null
) {
  if (
    !site.publicLinkSourceJobId ||
    !sourceScenario ||
    sourceScenario.lastSmokeJobId !== site.publicLinkSourceJobId ||
    sourceScenario.lastSmokeStatus !== "succeeded"
  ) return null;
  return readAuthenticatedPlacementCanaryMode(sourceScenario.schema);
}

export function authenticatedPlacementFailedNonStrictCanaryMode(
  scenario?: {
    schema: unknown;
    lastSmokeJobId: string | null;
    lastSmokeStatus: string | null;
    lastSmokeMessage?: string | null;
    publicLinkClass?: string | null;
  } | null
) {
  return authenticatedPlacementFailedNonStrictEvidence(scenario)?.mode ?? null;
}

export function authenticatedPlacementFailedNonStrictEvidence(
  scenario?: {
    schema: unknown;
    lastSmokeJobId: string | null;
    lastSmokeStatus: string | null;
    lastSmokeMessage?: string | null;
    publicLinkClass?: string | null;
  } | null
) {
  const structuredClass = ["public_nofollow", "non_indexable", "public_target_link_missing"].includes(scenario?.publicLinkClass ?? "")
    ? scenario!.publicLinkClass as "public_nofollow" | "non_indexable" | "public_target_link_missing"
    : null;
  if (!scenario?.lastSmokeJobId) return null;
  const classification = structuredClass ?? (
    scenario.lastSmokeStatus === "failed"
      ? scenario.lastSmokeMessage === AUTHENTICATED_PLACEMENT_PUBLIC_NOFOLLOW_MESSAGE
        ? "public_nofollow"
        : scenario.lastSmokeMessage === AUTHENTICATED_PLACEMENT_PUBLIC_TARGET_MISSING_MESSAGE
          ? "public_target_link_missing"
          : null
      : null
  );
  if (!classification) return null;
  const mode = readAuthenticatedPlacementCanaryMode(scenario.schema);
  return mode ? { mode, classification } : null;
}

export function withAuthenticatedPlacementSiteClaim(
  schema: unknown,
  site: { status: string; updatedAt: Date }
) {
  if (!isAuthenticatedPlacementRecoverySiteStatus(site.status)) {
    throw new Error(`Site status ${site.status} cannot be captured for authenticated placement recovery`);
  }
  return {
    ...(readRecord(schema) ?? {}),
    authenticatedPlacementSiteClaim: {
      status: site.status,
      updatedAt: site.updatedAt.toISOString()
    }
  };
}

export function readAuthenticatedPlacementSiteClaim(schema: unknown): {
  status: AuthenticatedPlacementRecoverySiteStatus;
  updatedAt: Date;
} | null {
  const claim = readRecord(readRecord(schema)?.authenticatedPlacementSiteClaim);
  const status = typeof claim?.status === "string" ? claim.status : "";
  const updatedAt = typeof claim?.updatedAt === "string" ? new Date(claim.updatedAt) : null;
  if (!isAuthenticatedPlacementRecoverySiteStatus(status) || !updatedAt || !Number.isFinite(updatedAt.getTime())) return null;
  return { status: status as AuthenticatedPlacementRecoverySiteStatus, updatedAt };
}

export function authenticatedPlacementSiteClaimMatches(
  site: { status: string; updatedAt: Date },
  claim: { status: string; updatedAt: Date }
) {
  return site.status === claim.status && site.updatedAt.getTime() === claim.updatedAt.getTime();
}

function readRecord(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}

function readCanaryMode(input: unknown): AuthenticatedPlacementCanaryMode | null {
  return [
    "wowonder_feed",
    "dle_profile",
    "read_blog_content",
    "profile",
    "profile_social",
    "writefreely_content",
    "ossn_content"
  ].includes(typeof input === "string" ? input : "")
    ? input as AuthenticatedPlacementCanaryMode
    : null;
}
