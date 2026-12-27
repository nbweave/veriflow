import { hasExplicitSiteMutationPermission } from "./site-mutation-permission";

export const DIRECT_PERMISSION_SOURCE_MUTATION_ERROR =
  "permissionSource is managed only by POST /sites/permission-evidence/intake";

export const IMPORT_AUTOMATION_ENABLE_ERROR =
  "General site import cannot enable automation; import the site first, apply permission evidence, then enable automation";

export function directPermissionSourceMutationReason(input: unknown) {
  const value = record(input);
  return value && Object.prototype.hasOwnProperty.call(value, "permissionSource")
    ? DIRECT_PERMISSION_SOURCE_MUTATION_ERROR
    : null;
}

export function permissionSourceImportColumnReason(columns: string[]) {
  return columns.some((column) => normalizedColumn(column) === "permissionsource")
    ? DIRECT_PERMISSION_SOURCE_MUTATION_ERROR
    : null;
}

export function automationEnableReason(
  site: { permissionSource?: string | null; permissionEvidence?: readonly unknown[] },
  requested: unknown
) {
  if (requested !== true) return null;
  if (!hasExplicitSiteMutationPermission(site)) {
    return "automationAllowed cannot be enabled before verified permission evidence is applied";
  }
  if (Array.isArray(site.permissionEvidence) && site.permissionEvidence.length === 0) {
    return "automationAllowed cannot be enabled before structured permission evidence is applied";
  }
  return null;
}

function normalizedColumn(input: string) {
  return input.trim().toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function record(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input)
    ? input as Record<string, unknown>
    : null;
}
