export const PENDING_CANDIDATE_PERMISSION_SOURCE =
  "MVP4 candidate intake upload; active status still requires passed tests and operator confirmation.";

export const SITE_MUTATION_PERMISSION_ERROR =
  "Site permissionSource must record owned, synthetic, site-owner-approved, written-permission, terms-permit-automation, or public-registration-reviewed evidence before registration or publication";

const EXPLICIT_PERMISSION_MARKER =
  /^(?:owned|synthetic|site-owner-approved|written-permission|terms-permit-automation|public-registration-reviewed):\s*\S(?:.*\S)?$/i;

/**
 * A workbook/import/audit label and approval from our own user/operator/client
 * are provenance, not authority over a third-party site. Authorization must
 * record ownership/control, permission from the site owner, written third-party
 * permission, terms that explicitly permit automation, an operator-reviewed
 * public self-registration workflow, or a synthetic harness. Public
 * registration evidence is deliberately distinct from site ownership and
 * never implies a CMS credential.
 */
export function hasExplicitSiteMutationPermission(site: { permissionSource?: string | null }): boolean {
  const source = site.permissionSource?.trim();
  if (!source) return false;
  return EXPLICIT_PERMISSION_MARKER.test(source);
}

export function siteMutationPermissionFailure(site: { permissionSource?: string | null }): string | null {
  return hasExplicitSiteMutationPermission(site) ? null : SITE_MUTATION_PERMISSION_ERROR;
}
