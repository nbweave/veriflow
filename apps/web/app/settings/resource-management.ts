import type { SettingsRole } from "./user-management";

export const PROXY_POOL_STATUSES = ["active", "degraded", "disabled"] as const;
export const PROXY_ALLOWED_USES = [
  "placement",
  "production_placement",
  "all",
  "preflight",
  "site_intake",
  "captcha_only"
] as const;
export const PROXY_COST_MODELS = [
  "free",
  "fixed",
  "per_gb",
  "per_request",
  "per_endpoint",
  "provider_contract"
] as const;
export const EMAIL_ACCOUNT_STATUSES = ["available", "reserved", "used", "failed", "disabled"] as const;

export function canManageOperationalResources(role: SettingsRole | undefined) {
  return role === "admin";
}

export function isPlacementPool(pool: { status: string; allowedUse: string | null }) {
  return pool.status === "active" && isPlacementAllowedUse(pool.allowedUse);
}

export function isPlacementAllowedUse(allowedUse: string | null | undefined) {
  if (!allowedUse) return false;
  return allowedUse
    .split(/[,;\s]+/)
    .filter(Boolean)
    .some((token) => ["placement", "production_placement", "all"].includes(token));
}
