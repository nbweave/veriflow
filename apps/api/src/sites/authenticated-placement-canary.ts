import {
  normalizePath,
  record,
  stringValue
} from "./authenticated-placement-canary-shared";
import {
  buildAuthenticatedSurfaceCandidateCanarySchema,
  buildAuthenticatedCommentsAProfileCanarySchema,
  buildAuthenticatedPublicTextProfileCanarySchema,
  buildAuthenticatedMakerHubSocialProfileCanarySchema,
  buildAuthenticatedCreativeAProfileCanarySchema,
  buildAuthenticatedPlacementCanarySchema,
  buildAuthenticatedCommunityAProfileCanarySchema,
  buildAuthenticatedDleProfileCanarySchema,
  buildAuthenticatedMybbProfileCanarySchema
} from "./authenticated-placement-canary-profile";
import {
  buildAuthenticatedWriteFreelyContentCanarySchema,
  buildAuthenticatedOssnContentCanarySchema,
  buildAuthenticatedWoWonderFeedCanarySchema,
  buildAuthenticatedContentPlacementCanarySchema
} from "./authenticated-placement-canary-content";

export type AuthenticatedPlacementCanaryMode =
  | "wowonder_feed"
  | "dle_profile"
  | "mybb_profile"
  | "read_blog_content"
  | "profile"
  | "profile_social"
  | "writefreely_content"
  | "ossn_content";

/**
 * Resolves the exact schema and priority used by the authenticated placement
 * endpoint. Keeping this decision in one pure function lets read-only
 * inventory reports preview the production choice without creating a job.
 */
export function resolveAuthenticatedPlacementCanary(input: {
  analysis: unknown;
  draftSchema: unknown;
  siteUrl: unknown;
}): { schema: Record<string, unknown>; canaryMode: AuthenticatedPlacementCanaryMode } | null {
  if (registrationEvidenceStillNeedsActivation(input.analysis)) return null;
  const woWonderFeedSchema = buildAuthenticatedWoWonderFeedCanarySchema(input.analysis, input.siteUrl);
  const dleProfileSchema = woWonderFeedSchema ? null : buildAuthenticatedDleProfileCanarySchema(input.analysis);
  const mybbProfileSchema = woWonderFeedSchema || dleProfileSchema
    ? null
    : buildAuthenticatedMybbProfileCanarySchema(input.analysis, input.siteUrl);
  const communityaProfileSchema = woWonderFeedSchema || dleProfileSchema || mybbProfileSchema
    ? null
    : buildAuthenticatedCommunityAProfileCanarySchema(input.analysis, input.siteUrl);
  const sketchBoardProfileSchema = woWonderFeedSchema || dleProfileSchema || mybbProfileSchema || communityaProfileSchema
    ? null
    : buildAuthenticatedCreativeAProfileCanarySchema(input.analysis, input.siteUrl);
  const makerHubSocialProfileSchema = woWonderFeedSchema || dleProfileSchema || mybbProfileSchema || communityaProfileSchema || sketchBoardProfileSchema
    ? null
    : buildAuthenticatedMakerHubSocialProfileCanarySchema(input.analysis, input.siteUrl);
  const surfaceDiscoveryProfileSchema = woWonderFeedSchema || dleProfileSchema || mybbProfileSchema || communityaProfileSchema || sketchBoardProfileSchema || makerHubSocialProfileSchema
    ? null
    : buildAuthenticatedSurfaceCandidateCanarySchema(input.analysis, input.siteUrl);
  const commentsaProfileSchema = woWonderFeedSchema || dleProfileSchema || mybbProfileSchema || communityaProfileSchema || sketchBoardProfileSchema || makerHubSocialProfileSchema || surfaceDiscoveryProfileSchema
    ? null
    : buildAuthenticatedCommentsAProfileCanarySchema(input.analysis, input.siteUrl);
  const publicTextProfileSchema = woWonderFeedSchema || dleProfileSchema || mybbProfileSchema || communityaProfileSchema || sketchBoardProfileSchema || makerHubSocialProfileSchema || commentsaProfileSchema
    ? null
    : buildAuthenticatedPublicTextProfileCanarySchema(input.analysis, input.siteUrl);
  const readBlogContentSchema = woWonderFeedSchema || dleProfileSchema || mybbProfileSchema || communityaProfileSchema || sketchBoardProfileSchema || makerHubSocialProfileSchema || commentsaProfileSchema || publicTextProfileSchema
    ? null
    : buildAuthenticatedContentPlacementCanarySchema(input.analysis, input.draftSchema, input.siteUrl);
  const profileSchema = woWonderFeedSchema || dleProfileSchema || mybbProfileSchema || communityaProfileSchema || sketchBoardProfileSchema || makerHubSocialProfileSchema || commentsaProfileSchema || publicTextProfileSchema || readBlogContentSchema
    ? null
    : buildAuthenticatedPlacementCanarySchema(input.analysis);
  const writeFreelyContentSchema = woWonderFeedSchema || dleProfileSchema || mybbProfileSchema || communityaProfileSchema || makerHubSocialProfileSchema || commentsaProfileSchema || readBlogContentSchema || profileSchema
    ? null
    : buildAuthenticatedWriteFreelyContentCanarySchema(input.analysis, input.draftSchema, input.siteUrl);
  const ossnContentSchema = woWonderFeedSchema || dleProfileSchema || mybbProfileSchema || communityaProfileSchema || makerHubSocialProfileSchema || commentsaProfileSchema || readBlogContentSchema || profileSchema || writeFreelyContentSchema
    ? null
    : buildAuthenticatedOssnContentCanarySchema(input.analysis, input.siteUrl);

  if (woWonderFeedSchema) return { schema: woWonderFeedSchema, canaryMode: "wowonder_feed" };
  if (dleProfileSchema) return { schema: dleProfileSchema, canaryMode: "dle_profile" };
  if (mybbProfileSchema) return { schema: mybbProfileSchema, canaryMode: "mybb_profile" };
  if (communityaProfileSchema) return { schema: communityaProfileSchema, canaryMode: "profile" };
  if (sketchBoardProfileSchema) return { schema: sketchBoardProfileSchema, canaryMode: "profile" };
  if (makerHubSocialProfileSchema) return { schema: makerHubSocialProfileSchema, canaryMode: "profile_social" };
  if (surfaceDiscoveryProfileSchema) return { schema: surfaceDiscoveryProfileSchema, canaryMode: "profile" };
  if (commentsaProfileSchema) return { schema: commentsaProfileSchema, canaryMode: "profile" };
  if (publicTextProfileSchema) return { schema: publicTextProfileSchema, canaryMode: "profile" };
  if (readBlogContentSchema) return { schema: readBlogContentSchema, canaryMode: "read_blog_content" };
  if (profileSchema) return { schema: profileSchema, canaryMode: "profile" };
  if (writeFreelyContentSchema) return { schema: writeFreelyContentSchema, canaryMode: "writefreely_content" };
  if (ossnContentSchema) return { schema: ossnContentSchema, canaryMode: "ossn_content" };
  return null;
}

function registrationEvidenceStillNeedsActivation(analysisInput: unknown) {
  const registrationProbe = record(record(analysisInput)?.registrationProbe);
  if (registrationProbe?.status !== "registered") return false;
  const evidence = record(registrationProbe.evidence);
  return [registrationProbe.profileUrl, evidence?.url].some((input) => {
    const value = stringValue(input);
    if (!value) return false;
    try {
      const path = normalizePath(new URL(value).pathname);
      return path === "/unusual-login" || path === "/user-activation";
    } catch {
      return false;
    }
  });
}

export {
  buildAuthenticatedSurfaceCandidateCanarySchema,
  buildAuthenticatedCommentsAProfileCanarySchema,
  buildAuthenticatedPublicTextProfileCanarySchema,
  buildAuthenticatedMakerHubSocialProfileCanarySchema,
  buildAuthenticatedCreativeAProfileCanarySchema,
  buildAuthenticatedPlacementCanarySchema,
  buildAuthenticatedCommunityAProfileCanarySchema,
  buildAuthenticatedDleProfileCanarySchema,
  buildAuthenticatedMybbProfileCanarySchema,
  buildAuthenticatedWriteFreelyContentCanarySchema,
  buildAuthenticatedOssnContentCanarySchema,
  buildAuthenticatedWoWonderFeedCanarySchema,
  buildAuthenticatedContentPlacementCanarySchema
};
