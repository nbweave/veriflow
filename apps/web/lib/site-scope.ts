export type SiteScope = "external" | "internal" | "all";

export interface ScopedSite {
  isInternalHarness?: boolean;
}

export function matchesSiteScope(site: ScopedSite, scope: SiteScope) {
  if (scope === "internal") return Boolean(site.isInternalHarness);
  if (scope === "external") return !site.isInternalHarness;
  return true;
}
