import type { Prisma } from "@prisma/client";

export const SITE_REQUIRED_PERMISSION_SCOPES = ["content:publish", "automation:execute"] as const;
export const CMS_REQUIRED_PERMISSION_SCOPES = SITE_REQUIRED_PERMISSION_SCOPES;
export const CMS_CAPABILITY_PROBE_TTL_MS = 24 * 60 * 60 * 1_000;

export interface CmsPermissionEvidenceLike {
  id: string;
  siteId: string;
  scope: string[];
  revokedAt: Date | null;
  validUntil: Date | null;
}

export type SitePermissionEvidenceLike = CmsPermissionEvidenceLike;

export function sitePermissionEvidenceFailure(
  evidence: SitePermissionEvidenceLike | null | undefined,
  siteId: string,
  now = new Date()
): string | null {
  if (!evidence || evidence.siteId !== siteId) return "site_permission_evidence_missing";
  if (evidence.revokedAt) return "site_permission_evidence_revoked";
  if (evidence.validUntil && evidence.validUntil.getTime() <= now.getTime()) return "site_permission_evidence_expired";
  if (!SITE_REQUIRED_PERMISSION_SCOPES.every((scope) => evidence.scope.includes(scope))) {
    return "site_permission_scope_missing";
  }
  return null;
}

export interface CmsCredentialLike {
  id: string;
  siteId: string;
  cmsFamily: string;
  authMethod: string;
  status: string;
  lastProbeStatus: string | null;
  lastProbedAt: Date | null;
}

export function cmsPermissionEvidenceFailure(
  evidence: CmsPermissionEvidenceLike | null | undefined,
  siteId: string,
  now = new Date()
): string | null {
  const failure = sitePermissionEvidenceFailure(evidence, siteId, now);
  return failure?.replace(/^site_/, "cms_") ?? null;
}

export function cmsCredentialRuntimeFailure(
  credential: CmsCredentialLike | null | undefined,
  siteId: string,
  now = new Date(),
  acceptedStatuses: readonly string[] = ["active"]
): string | null {
  if (!credential || credential.siteId !== siteId) return "cms_credential_missing";
  if (credential.cmsFamily !== "wordpress" || credential.authMethod !== "application_password") {
    return "cms_credential_adapter_unsupported";
  }
  if (!acceptedStatuses.includes(credential.status)) return "cms_credential_not_active";
  if (credential.lastProbeStatus !== "verified" || !credential.lastProbedAt) return "cms_capability_probe_missing";
  if (now.getTime() - credential.lastProbedAt.getTime() > CMS_CAPABILITY_PROBE_TTL_MS) return "cms_capability_probe_expired";
  return null;
}

export function activeCmsPermissionWhere(now = new Date()): Prisma.SitePermissionEvidenceWhereInput {
  return activeSitePermissionWhere(now);
}

export function activeSitePermissionWhere(now = new Date()): Prisma.SitePermissionEvidenceWhereInput {
  return {
    revokedAt: null,
    AND: [
      { OR: [{ validUntil: null }, { validUntil: { gt: now } }] },
      { scope: { hasEvery: [...SITE_REQUIRED_PERMISSION_SCOPES] } }
    ]
  };
}
