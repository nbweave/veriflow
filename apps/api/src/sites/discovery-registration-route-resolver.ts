import {
  createBrowserSiteIntakeAnalyzer,
  type BrowserSiteIntakeAnalyzer,
  type BrowserSiteIntakeAnalyzerOptions
} from "./browser-site-intake-analysis";

const RESOLUTION_VERSION = 1;

/*
 * A route resolution needs evidence from the entry page only: either a
 * rendered registration CTA or a registration form already present on that
 * page.  Fetching each candidate CTA here does not make the resolution more
 * trustworthy — the exact family observer owns that later form inspection —
 * and turns one historical candidate into up to nine navigations.
 */
export const DISCOVERY_REGISTRATION_ROUTE_RESOLVER_ENTRY_LINK_FETCH_LIMIT = 0;

export type DiscoveryRegistrationRouteResolutionReason =
  | "invalid_candidate_url"
  | "observation_not_html"
  | "missing_registration_map"
  | "no_same_host_registration_route"
  | "existing_contract_or_probe";

export interface DiscoveryRegistrationRouteEvidence {
  url: string;
  label?: string;
  evidence: string;
}

/**
 * Route facts only. This is deliberately not a registration contract: it
 * never contains form selectors, credentials, CAPTCHA tokens, or instructions
 * to interact with a form.
 */
export interface DiscoveryRegistrationRouteResolution {
  version: typeof RESOLUTION_VERSION;
  kind: "browser_intake_same_host_registration_routes_v1";
  candidateUrl: string;
  entryUrl: string;
  registrationUrl: string;
  observedAt: string;
  analyzer: string;
  httpStatus?: number;
  source: "html_fetch";
  evidence: DiscoveryRegistrationRouteEvidence[];
}

export type DiscoveryRegistrationRouteClassification =
  | { resolution: DiscoveryRegistrationRouteResolution; reason: null }
  | { resolution: null; reason: Exclude<DiscoveryRegistrationRouteResolutionReason, "existing_contract_or_probe"> };

export interface DiscoveryRegistrationRouteResolverInput {
  candidateUrl: string;
  analysis: unknown;
}

export interface DiscoveryRegistrationRouteResolverResult {
  resolution: DiscoveryRegistrationRouteResolution | null;
  mergedAnalysis: Record<string, unknown> | null;
  reason: DiscoveryRegistrationRouteResolutionReason | null;
}

export interface BrowserDiscoveryRegistrationRouteResolver {
  /**
   * Performs GET/HEAD-only browser intake and returns an analysis update only
   * when a rendered same-host registration entry route was observed.
   */
  resolve(input: DiscoveryRegistrationRouteResolverInput): Promise<DiscoveryRegistrationRouteResolverResult>;
  close(): Promise<void>;
}

export interface BrowserDiscoveryRegistrationRouteResolverOptions {
  timeoutMs: number;
  settleMs: number;
  maxEntryLinksToFetch: number;
  proxy?: BrowserSiteIntakeAnalyzerOptions["proxy"];
}

/**
 * Builds a safe browser-backed route resolver. The wrapped intake analyzer
 * rejects all non-GET/HEAD browser requests, never reveals signup modals, and
 * does not fill or submit a form. This layer only resolves routes for a later
 * exact-family observer; it has no job, account, CAPTCHA, promotion, or
 * placement capability.
 */
export async function createBrowserDiscoveryRegistrationRouteResolver(
  options: BrowserDiscoveryRegistrationRouteResolverOptions
): Promise<BrowserDiscoveryRegistrationRouteResolver> {
  const intake = await createBrowserSiteIntakeAnalyzer({
    timeoutMs: options.timeoutMs,
    settleMs: options.settleMs,
    maxEntryLinksToFetch: DISCOVERY_REGISTRATION_ROUTE_RESOLVER_ENTRY_LINK_FETCH_LIMIT,
    strictGetOnly: true,
    followAgreementForms: false,
    revealSignupModals: false,
    ...(options.proxy ? { proxy: options.proxy } : {})
  });
  return createDiscoveryRegistrationRouteResolver(intake);
}

/** Injectable form of the browser resolver, useful when callers manage a shared intake browser. */
export function createDiscoveryRegistrationRouteResolver(
  intake: Pick<BrowserSiteIntakeAnalyzer, "analyze" | "close">
): BrowserDiscoveryRegistrationRouteResolver {
  return {
    async resolve(input) {
      const candidateUrl = canonicalUrl(input.candidateUrl);
      if (!candidateUrl) {
        return { resolution: null, mergedAnalysis: null, reason: "invalid_candidate_url" };
      }
      const currentAnalysis = record(input.analysis);
      if (!currentAnalysis) {
        return { resolution: null, mergedAnalysis: null, reason: "missing_registration_map" };
      }

      const currentMap = record(currentAnalysis.registrationMap);
      if (!currentMap) {
        return {
          resolution: null,
          mergedAnalysis: null,
          reason: record(currentAnalysis.registrationProbe) ? "existing_contract_or_probe" : "missing_registration_map"
        };
      }
      if (hasProtectedRegistrationState(currentAnalysis, currentMap)) {
        return { resolution: null, mergedAnalysis: null, reason: "existing_contract_or_probe" };
      }

      const observed = await intake.analyze(candidateUrl);
      const classified = classifyObservedDiscoveryRegistrationRoutes(candidateUrl, observed.analysis, new Date());
      if (!classified.resolution) {
        return { resolution: null, mergedAnalysis: null, reason: classified.reason };
      }
      const mergedAnalysis = mergeObservedDiscoveryRegistrationRoutes(currentAnalysis, classified.resolution);
      return {
        resolution: classified.resolution,
        mergedAnalysis,
        reason: mergedAnalysis ? null : "existing_contract_or_probe"
      };
    },
    async close() {
      await intake.close();
    }
  };
}

/**
 * Purely converts a browser-intake report into safe route evidence. URL
 * fallback reports never pass: a route must have come from rendered HTML
 * observed by the guarded browser and stay on the candidate's exact host.
 */
export function classifyObservedDiscoveryRegistrationRoutes(
  candidateUrl: string,
  observedAnalysis: unknown,
  now = new Date()
): DiscoveryRegistrationRouteClassification {
  const candidate = canonicalUrl(candidateUrl);
  if (!candidate) return { resolution: null, reason: "invalid_candidate_url" };
  const analysis = record(observedAnalysis);
  const map = record(analysis?.registrationMap);
  if (!analysis || analysis.source !== "html_fetch" || map?.source !== "html_fetch") {
    return { resolution: null, reason: "observation_not_html" };
  }
  if (!map) return { resolution: null, reason: "missing_registration_map" };

  const entryUrl = sameHostUrl(stringValue(map.entryUrl), candidate);
  if (!entryUrl) return { resolution: null, reason: "no_same_host_registration_route" };

  const evidence = observedEntryLinks(map.discoveredEntryLinks, candidate);
  const observedRegistration = sameHostUrl(stringValue(map.registrationUrl), candidate);
  const directFormObserved = record(analysis.capabilities)?.registrationFormDetected === true;
  const routeFromEntryLink = evidence.find((entry) => entry.url === observedRegistration) ?? null;
  const directlyObservedRegistrationRoute = Boolean(
    observedRegistration &&
    directFormObserved &&
    isAllowedRegistrationRoute(observedRegistration, null, null, true)
  );

  // A distinct, rendered signup link is useful even if the intake's bounded
  // fetch did not yet reach a complete form. Prefer the map's fetched route
  // only when it was directly observed as a form or as one of those links.
  const registrationUrl = observedRegistration && (directlyObservedRegistrationRoute || routeFromEntryLink)
    ? observedRegistration
    : evidence[0]?.url;
  if (!registrationUrl) return { resolution: null, reason: "no_same_host_registration_route" };

  const observedAt = recentIso(now);
  const analyzer = boundedText(analysis.analyzer, 160) ?? "browser_site_intake";
  const httpStatus = validHttpStatus(analysis.httpStatus) ? analysis.httpStatus : undefined;
  const registrationEvidence = routeFromEntryLink ?? evidence.find((entry) => entry.url === registrationUrl);
  const resolvedEvidence = dedupeEvidence([
    ...(registrationEvidence ? [registrationEvidence] : []),
    ...evidence
  ]);
  if (resolvedEvidence.length === 0 && !directFormObserved) {
    return { resolution: null, reason: "no_same_host_registration_route" };
  }

  return {
    reason: null,
    resolution: {
      version: RESOLUTION_VERSION,
      kind: "browser_intake_same_host_registration_routes_v1",
      candidateUrl: candidate,
      entryUrl,
      registrationUrl,
      observedAt,
      analyzer,
      ...(httpStatus ? { httpStatus } : {}),
      source: "html_fetch",
      evidence: resolvedEvidence
    }
  };
}

/**
 * Merges only a current registration route and its browser evidence. It does
 * not copy fields, selectors, submit controls, stages, or capability claims
 * from intake because those remain the responsibility of exact adapters.
 * Existing exact contracts and registration probes are left untouched.
 */
export function mergeObservedDiscoveryRegistrationRoutes(
  analysis: Record<string, unknown>,
  resolution: DiscoveryRegistrationRouteResolution
): Record<string, unknown> | null {
  const map = record(analysis.registrationMap);
  if (!map || hasProtectedRegistrationState(analysis, map)) return null;
  const existingEntries = array(map.discoveredEntryLinks);
  const routeEntries = resolution.evidence.map((entry) => ({
    url: entry.url,
    ...(entry.label ? { label: entry.label } : {}),
    evidence: `GET-only browser intake route observed: ${entry.evidence}`
  }));
  return {
    ...analysis,
    registrationMap: {
      ...map,
      entryUrl: resolution.entryUrl,
      registrationUrl: resolution.registrationUrl,
      discoveredEntryLinks: dedupeStoredEntries([...existingEntries, ...routeEntries])
    },
    discoveryRegistrationRouteResolution: resolution
  };
}

function hasProtectedRegistrationState(analysis: Record<string, unknown>, map: Record<string, unknown>) {
  if (record(analysis.registrationProbe)) return true;
  return [
    "extendedRegistration",
    "genericExactRegistration",
    "hcaptcha",
    "observedForumRegistration",
    "familyBrowserContract",
    "observedMybbDiscuzRegistration",
    "bbpressRegistration"
  ].some((key) => record(map[key]));
}

function observedEntryLinks(input: unknown, candidate: string): DiscoveryRegistrationRouteEvidence[] {
  return dedupeEvidence(array(input).flatMap((entry) => {
    const value = record(entry);
    const url = sameHostUrl(stringValue(value?.url), candidate);
    const evidence = boundedText(value?.evidence, 240);
    const label = boundedText(value?.label, 120);
    if (!url || !evidence || !isAllowedRegistrationRoute(url, label, evidence)) return [];
    return [{ url, evidence, ...(label ? { label } : {}) }];
  }));
}

/**
 * Intake links are deliberately treated more strictly than arbitrary page
 * text.  A search result, RSS feed, post, topic, or forum index can mention
 * "register" many times without being an account-entry route.  Known
 * platform routes remain valid, while an otherwise-neutral URL needs a
 * CTA-shaped link label/evidence from the rendered page.
 */
function isAllowedRegistrationRoute(
  rawUrl: string,
  label: string | null,
  evidence: string | null,
  directFormObserved = false
) {
  const url = exactUrl(rawUrl);
  if (!url) return false;
  if (isExplicitRegistrationRoute(url)) return true;
  if (isNonRegistrationContentRoute(url)) return false;
  return directFormObserved || hasDirectRegistrationCta(label) || hasDirectRegistrationCta(evidence);
}

function isExplicitRegistrationRoute(url: URL) {
  const path = decodedPath(url);
  if (/(?:^|\/)(?:register|registration|signup|sign-up|join|create[-_]?account|new[-_]?account)(?:\/|$)/i.test(path)) return true;
  if (/(?:^|\/)(?:register|registration|signup|sign-up)\.php$/i.test(path)) return true;

  const filename = path.split("/").pop() ?? "";
  if (filename === "wp-login.php") return queryValue(url, "action") === "register";
  if (filename === "index.php") {
    return queryValue(url, "do") === "register" ||
      queryValue(url, "action") === "register" ||
      hasQueryKey(url, "register");
  }
  if (["ucp.php", "profile.php"].includes(filename)) return queryValue(url, "mode") === "register";
  if (filename === "member.php") return queryValue(url, "action") === "register" || queryValue(url, "mod") === "register";
  return false;
}

function isNonRegistrationContentRoute(url: URL) {
  const path = decodedPath(url);
  if (["s", "search", "q", "query"].some((key) => hasQueryKey(url, key))) return true;
  if (hasQueryKey(url, "feed") || ["rss", "atom"].includes(queryValue(url, "format") ?? "")) return true;
  if (/\/(?:feed|feeds|rss|atom)\/?$/i.test(path)) return true;
  if (/^\/\d{4}\/\d{1,2}(?:\/\d{1,2})?(?:\/|$)/.test(path)) return true;
  if (/(?:^|\/)(?:article|articles|blog|blogs|post|posts|story|stories|news|read-blog)(?:[\/._-]|$)/i.test(path)) return true;
  if (/(?:^|\/)(?:thread|threads|topic|topics|discussion|discussions|showthread|viewtopic)(?:[\/._-]|$)/i.test(path)) return true;
  if (/(?:^|\/)(?:forum|forums|board|boards|forumdisplay|showforum)(?:[\/._-]|$)/i.test(path)) return true;
  return ["p", "page_id", "attachment_id", "article", "post", "topic", "thread", "forum", "board"].some((key) => hasQueryKey(url, key));
}

function hasDirectRegistrationCta(value: string | null) {
  if (!value) return false;
  const text = value
    .replace(/^(?:link|button|anchor)\s+(?:text|label)\s*=\s*/i, "")
    .trim()
    .replace(/\s+/g, " ");
  return /^(?:register|registration|sign[ _-]?up|signup)(?:\s+(?:now|here|today|free))?[!.,:;]*$/i.test(text) ||
    /^join(?:\s+(?:now|us|today|free))?[!.,:;]*$/i.test(text) ||
    /^(?:create|open|start)\s+(?:an?\s+)?account(?:\s+(?:now|here|today|free))?[!.,:;]*$/i.test(text) ||
    /^new\s+account(?:\s+(?:now|here|today|free))?[!.,:;]*$/i.test(text) ||
    /^(?:registration|signup)\s+(?:link|entry|form)\s+(?:observed|detected|rendered)$/i.test(text);
}

function decodedPath(url: URL) {
  try {
    return decodeURIComponent(url.pathname).toLowerCase();
  } catch {
    return url.pathname.toLowerCase();
  }
}

function queryValue(url: URL, name: string) {
  const value = [...url.searchParams.entries()].find(([key]) => key.toLowerCase() === name)?.[1];
  return value?.trim().toLowerCase() ?? null;
}

function hasQueryKey(url: URL, name: string) {
  return [...url.searchParams.keys()].some((key) => key.toLowerCase() === name);
}

function sameHostUrl(input: string | null, candidateUrl: string) {
  const candidate = exactUrl(candidateUrl);
  const value = input ? exactUrl(input) : null;
  if (!candidate || !value || value.host.toLowerCase() !== candidate.host.toLowerCase()) return null;
  return canonicalUrl(value.toString());
}

function canonicalUrl(input: string) {
  const url = exactUrl(input);
  if (!url) return null;
  url.hash = "";
  return url.toString();
}

function exactUrl(input: string) {
  try {
    const url = new URL(input);
    return ["http:", "https:"].includes(url.protocol) && Boolean(url.hostname) && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

function recentIso(now: Date) {
  return Number.isFinite(now.getTime()) ? now.toISOString() : new Date().toISOString();
}

function validHttpStatus(value: unknown): value is number {
  return Number.isInteger(value) && Number(value) >= 100 && Number(value) <= 599;
}

function boundedText(value: unknown, maxLength: number) {
  return typeof value === "string" && value.trim() ? value.trim().replace(/\s+/g, " ").slice(0, maxLength) : null;
}

function dedupeEvidence(entries: DiscoveryRegistrationRouteEvidence[]) {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    if (seen.has(entry.url)) return false;
    seen.add(entry.url);
    return true;
  });
}

function dedupeStoredEntries(entries: unknown[]) {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    const url = stringValue(record(entry)?.url);
    if (!url || seen.has(url)) return false;
    seen.add(url);
    return true;
  });
}

function array(value: unknown) { return Array.isArray(value) ? value : []; }
function record(value: unknown): Record<string, unknown> | null { return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null; }
function stringValue(value: unknown) { return typeof value === "string" && value.trim() ? value.trim() : null; }
