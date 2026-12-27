export interface SiteIdentity {
  domain?: string | null;
  url?: string | null;
  notes?: string | null;
  permissionSource?: string | null;
}

const DEFAULT_HARNESS_DOMAINS = [
  "demo-vps-smoke.local",
  "harness.example.test"
];

function configuredHarnessDomains(): string[] {
  const raw = process.env.INTERNAL_HARNESS_DOMAINS ?? "";
  const extra = raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  return [...DEFAULT_HARNESS_DOMAINS, ...extra];
}

export function isInternalHarnessSite(site: SiteIdentity): boolean {
  const domain = (site.domain ?? "").toLowerCase();
  const url = (site.url ?? "").toLowerCase();
  const harnessDomains = configuredHarnessDomains();

  return (
    harnessDomains.some((host) => domain === host || domain.endsWith(`.${host}`)) ||
    url.includes("/harness/") ||
    url.includes("/mvp2-harness/") ||
    (domain.startsWith("mvp2-") && domain.includes(".veriflow-"))
  );
}
