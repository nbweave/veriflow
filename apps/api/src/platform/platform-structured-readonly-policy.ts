export type StructuredReadonlyPolicySite = {
  domain?: string | null;
  url?: string | null;
  status?: string | null;
  requiresCaptcha?: boolean;
  requiresProxy?: boolean;
  disabledUntil?: Date | null;
  anonymousEnrichments?: ReadonlyArray<{
    blockedReason: string | null;
  }>;
};

/** Read-only admission is intentionally derived only from typed state.
 * Human-readable notes, reasons, and provenance text are never inputs. */
export function structuredReadonlyAdmissionBlocker(
  site: StructuredReadonlyPolicySite | null | undefined,
  now = new Date()
): string | null {
  if (!site) return "SITE_NOT_FOUND";
  if (!isCanonicalPublicHttpsSite(site)) return "PUBLIC_HTTPS_DOMAIN_REQUIRED";
  void now;
  return null;
}

function isCanonicalPublicHttpsSite(site: Pick<StructuredReadonlyPolicySite, "domain" | "url">) {
  try {
    const url = new URL(site.url ?? "");
    const domain = canonicalHost(site.domain ?? "");
    return url.protocol === "https:"
      && !url.username
      && !url.password
      && !url.port
      && domain.includes(".")
      && canonicalHost(url.hostname) === domain;
  } catch {
    return false;
  }
}

function canonicalHost(value: string) {
  return value.trim().toLowerCase().replace(/^www\./u, "").replace(/\.$/u, "");
}
