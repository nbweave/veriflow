export interface AhrefsMetrics {
  provider: "ahrefs";
  url: string;
  domainRating?: number;
  urlRating?: number;
  organicTraffic?: number;
  organicCost?: number;
  organicKeywords?: number;
  refDomains?: number;
  backlinks?: number;
  topCountry?: string;
  topCountryTraffic?: number;
  error?: string;
  fetchedAt: string;
  cacheHit?: boolean;
}

export interface AhrefsSeoFilters {
  minDomainRating?: number;
  minUrlRating?: number;
  minOrganicTraffic?: number;
  minRefDomains?: number;
  minBacklinks?: number;
  allowedTopCountries?: string[];
}

export interface AhrefsSeoDecision {
  status: "accepted" | "rejected" | "manual_review";
  reason?: string;
  failed: string[];
}

export const DEFAULT_AHREFS_SEO_FILTERS: AhrefsSeoFilters = {
  minDomainRating: 10,
  minOrganicTraffic: 100
};

export const AHREFS_BATCH_SELECT = [
  "url",
  "domain_rating",
  "url_rating",
  "org_traffic",
  "org_cost",
  "org_keywords",
  "org_traffic_top_by_country",
  "refdomains",
  "backlinks"
] as const;

export function buildAhrefsBatchRequest(input: { urls: string[]; country?: string | null }) {
  const country = input.country?.trim().toLowerCase();
  return {
    select: [...AHREFS_BATCH_SELECT],
    ...(country && /^[a-z]{2}$/.test(country) ? { country } : {}),
    volume_mode: "monthly",
    targets: input.urls.map((url) => ({
      url,
      mode: "exact",
      protocol: "both"
    })),
    output: "json"
  };
}

export function normalizeAhrefsMetrics(raw: Record<string, unknown>, fetchedAt = new Date()): AhrefsMetrics {
  const topCountryTuple = Array.isArray(raw.org_traffic_top_by_country) ? raw.org_traffic_top_by_country[0] : undefined;
  const topCountry = Array.isArray(topCountryTuple) && typeof topCountryTuple[0] === "string" ? topCountryTuple[0].toUpperCase() : undefined;
  const topCountryTraffic = Array.isArray(topCountryTuple) ? readNumber(topCountryTuple[1]) : undefined;

  return {
    provider: "ahrefs",
    url: String(raw.url ?? ""),
    domainRating: readNumber(raw.domain_rating),
    urlRating: readNumber(raw.url_rating),
    organicTraffic: readNumber(raw.org_traffic),
    organicCost: readNumber(raw.org_cost),
    organicKeywords: readNumber(raw.org_keywords),
    refDomains: readNumber(raw.refdomains),
    backlinks: readNumber(raw.backlinks),
    topCountry,
    topCountryTraffic,
    error: typeof raw.error === "string" ? raw.error : undefined,
    fetchedAt: fetchedAt.toISOString()
  };
}

export function evaluateAhrefsSeoFilters(metrics: AhrefsMetrics, filters: AhrefsSeoFilters): AhrefsSeoDecision {
  if (metrics.error) {
    return {
      status: "manual_review",
      reason: "ahrefs_error",
      failed: ["ahrefs_error"]
    };
  }

  const failed: string[] = [];
  if (filters.minDomainRating !== undefined && (metrics.domainRating ?? 0) < filters.minDomainRating) failed.push("domain_rating_below_threshold");
  if (filters.minUrlRating !== undefined && (metrics.urlRating ?? 0) < filters.minUrlRating) failed.push("url_rating_below_threshold");
  if (filters.minOrganicTraffic !== undefined && (metrics.organicTraffic ?? 0) < filters.minOrganicTraffic) failed.push("organic_traffic_below_threshold");
  if (filters.minRefDomains !== undefined && (metrics.refDomains ?? 0) < filters.minRefDomains) failed.push("refdomains_below_threshold");
  if (filters.minBacklinks !== undefined && (metrics.backlinks ?? 0) < filters.minBacklinks) failed.push("backlinks_below_threshold");

  const allowedCountries = (filters.allowedTopCountries ?? []).map((country) => country.trim().toUpperCase()).filter(Boolean);
  if (allowedCountries.length && metrics.topCountry && !allowedCountries.includes(metrics.topCountry)) {
    failed.push("top_country_not_allowed");
  }

  if (failed.length) {
    return {
      status: "rejected",
      reason: "ahrefs_filter_failed",
      failed
    };
  }

  return {
    status: "accepted",
    failed
  };
}

export function readAhrefsSeoFilters(input: unknown): AhrefsSeoFilters {
  const seo = readSeoFilterRecord(input);
  const minDomainRating = readOptionalNumber(seo?.minDomainRating);
  const minUrlRating = readOptionalNumber(seo?.minUrlRating);
  const minOrganicTraffic = readOptionalNumber(seo?.minOrganicTraffic);
  const minRefDomains = readOptionalNumber(seo?.minRefDomains);
  const minBacklinks = readOptionalNumber(seo?.minBacklinks);
  const allowedTopCountries = readStringList(seo?.allowedTopCountries);

  return {
    minDomainRating: minDomainRating ?? DEFAULT_AHREFS_SEO_FILTERS.minDomainRating,
    minUrlRating,
    minOrganicTraffic: minOrganicTraffic ?? DEFAULT_AHREFS_SEO_FILTERS.minOrganicTraffic,
    minRefDomains,
    minBacklinks,
    allowedTopCountries
  };
}

function readSeoFilterRecord(input: unknown): Record<string, unknown> | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const record = input as Record<string, unknown>;
  return readRecord(record.seo) ?? record;
}

function readRecord(input: unknown): Record<string, unknown> | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  return input as Record<string, unknown>;
}

function readOptionalNumber(input: unknown): number | undefined {
  if (input === undefined || input === null || input === "") return undefined;
  const value = Number(input);
  return Number.isFinite(value) ? value : undefined;
}

function readNumber(input: unknown): number | undefined {
  if (typeof input === "number" && Number.isFinite(input)) return input;
  if (typeof input === "string" && input.trim() !== "") {
    const value = Number(input);
    if (Number.isFinite(value)) return value;
  }
  return undefined;
}

function readStringList(input: unknown): string[] | undefined {
  if (Array.isArray(input)) return input.map(String).map((value) => value.trim()).filter(Boolean);
  if (typeof input === "string") return input.split(/[\s,;]+/).map((value) => value.trim()).filter(Boolean);
  return undefined;
}
