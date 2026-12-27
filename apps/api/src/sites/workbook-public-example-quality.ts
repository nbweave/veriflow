import { domainToASCII } from "node:url";
import { robotsDisallowsPath } from "./site-learning-public-link-verification";
import { inspectPublicSurfaceForCensus, type PublicSurfaceCensusEvidence } from "./public-surface-census";

export type WorkbookPublicExampleClassification =
  | "external_dofollow_present"
  | "nofollow"
  | "non_indexable"
  | "dead"
  | "challenge"
  | "unknown";

export interface WorkbookPublicExampleSource {
  url: string;
  normalizedUrl: string;
  normalizedKey: string;
  sourceDomains: string[];
}

export interface WorkbookPublicExampleEvidence {
  requestedUrl: string;
  finalUrl?: string;
  httpStatus?: number;
  contentType?: string;
  xRobotsTag?: string;
  html?: string;
  robots?: { status?: number; text?: string; error?: string };
  error?: string;
}

export interface WorkbookPublicExampleQualityResult {
  classification: WorkbookPublicExampleClassification;
  reason: string;
  finalUrl: string | null;
  httpStatus: number | null;
  canonicalUrl: string | null;
  externalLinks: number;
  strictExternalLinks: number;
  nofollowExternalLinks: number;
  sampleExternalHosts: string[];
  publicSurfaceCensus?: PublicSurfaceCensusEvidence;
}

export interface WorkbookPublicExampleCensusResult extends WorkbookPublicExampleQualityResult {
  initialClassification: WorkbookPublicExampleClassification;
  initialReason: string;
  browserFallbackAttempted: boolean;
}

const BLOCKED_REL = new Set(["nofollow", "ugc", "sponsored"]);
const COMMON_SECOND_LEVEL_SUFFIXES = new Set(["ac", "co", "com", "edu", "gov", "net", "org"]);
const PRIVATE_SUFFIXES = [
  "blogspot.com",
  "github.io",
  "medium.com",
  "substack.com",
  "tumblr.com",
  "webflow.io",
  "wixsite.com",
  "wordpress.com"
];
const NON_PLACEMENT_HOSTS = [
  "cloudflare.com",
  "doubleclick.net",
  "facebook.com",
  "google-analytics.com",
  "google.com",
  "googletagmanager.com",
  "gravatar.com",
  "instagram.com",
  "linkedin.com",
  "pinterest.com",
  "tiktok.com",
  "twitter.com",
  "x.com",
  "youtube.com"
];

/** Extracts only the structured examples= token written by the workbook importer. */
export function parseWorkbookExampleUrlsFromNotes(notes: string) {
  const token = notes.match(/(?:^|\s)examples=([\s\S]*?)(?=\s+notes=|$)/i)?.[1] ?? "";
  return token
    .split("|")
    .map((value) => value.trim())
    .map((value) => normalizePublicExampleUrl(value))
    .filter((value): value is string => Boolean(value));
}

export function parseWorkbookPublicExampleBooleanOption(input: string | undefined, fallback = false) {
  const value = input?.trim().toLowerCase();
  if (!value) return fallback;
  if (["1", "true", "yes", "on"].includes(value)) return true;
  if (["0", "false", "no", "off"].includes(value)) return false;
  throw new Error("Workbook public-example boolean option must be true or false");
}

export function shouldUseWorkbookPublicExampleBrowserFallback(
  initial: Pick<WorkbookPublicExampleQualityResult, "classification">,
  enabled: boolean
) {
  return enabled && (initial.classification === "unknown" || initial.classification === "challenge");
}

export function mergeWorkbookPublicExampleBrowserFallback(
  initial: WorkbookPublicExampleQualityResult,
  browserResult?: WorkbookPublicExampleQualityResult
): WorkbookPublicExampleCensusResult {
  return {
    ...(browserResult ?? initial),
    initialClassification: initial.classification,
    initialReason: initial.reason,
    browserFallbackAttempted: Boolean(browserResult)
  };
}

export function collectWorkbookPublicExamples(rows: Array<{ domain?: string; notes?: string }>) {
  const examples = new Map<string, WorkbookPublicExampleSource>();
  for (const row of rows) {
    const sourceDomain = normalizeHostname(row.domain ?? "");
    for (const url of parseWorkbookExampleUrlsFromNotes(row.notes ?? "")) {
      const normalizedKey = normalizedPublicExampleKey(url);
      if (!normalizedKey) continue;
      const existing = examples.get(normalizedKey);
      if (existing) {
        if (sourceDomain && !existing.sourceDomains.includes(sourceDomain)) existing.sourceDomains.push(sourceDomain);
        continue;
      }
      examples.set(normalizedKey, {
        url,
        normalizedUrl: url,
        normalizedKey,
        sourceDomains: sourceDomain ? [sourceDomain] : []
      });
    }
  }
  return [...examples.values()]
    .map((entry) => ({ ...entry, sourceDomains: [...entry.sourceDomains].sort() }))
    .sort((left, right) => left.normalizedKey.localeCompare(right.normalizedKey));
}

export function classifyWorkbookPublicExampleEvidence(
  evidence: WorkbookPublicExampleEvidence
): WorkbookPublicExampleQualityResult {
  const html = evidence.html ?? "";
  const base = {
    finalUrl: evidence.finalUrl ?? null,
    httpStatus: evidence.httpStatus ?? null,
    canonicalUrl: null,
    externalLinks: 0,
    strictExternalLinks: 0,
    nofollowExternalLinks: 0,
    sampleExternalHosts: [] as string[],
    publicSurfaceCensus: inspectPublicSurfaceForCensus(evidence.finalUrl ?? evidence.requestedUrl, html)
  };
  if (evidence.error) return { classification: "unknown", reason: `fetch_error:${evidence.error}`, ...base };
  const status = evidence.httpStatus;
  if (!status) return { classification: "unknown", reason: "http_status_missing", ...base };
  if (isChallengeResponse(status, html)) return { classification: "challenge", reason: `challenge_http_${status}`, ...base };
  if (status < 200 || status >= 300) return { classification: "dead", reason: `http_${status}`, ...base };
  if (!/^text\/html\b/i.test((evidence.contentType ?? "").trim())) {
    return { classification: "unknown", reason: "response_not_html", ...base };
  }

  const requested = safeHttpUrl(evidence.requestedUrl);
  const final = safeHttpUrl(evidence.finalUrl ?? evidence.requestedUrl);
  if (!requested || !final) return { classification: "unknown", reason: "final_url_invalid", ...base };
  if (!sameSiteOwnerHost(requested.hostname, final.hostname)) {
    return { classification: "unknown", reason: "redirected_to_different_site_owner", ...base, finalUrl: final.toString() };
  }
  if (isPrivateOrChallengeRoute(final)) {
    return { classification: "challenge", reason: "redirected_to_auth_or_challenge_route", ...base, finalUrl: final.toString() };
  }

  const canonical = extractCanonicalUrl(html, final);
  const canonicalUrl = canonical.url;
  const pageRobots = extractRobotsDirectives(html);
  const headerRobots = directiveTokens(evidence.xRobotsTag ?? "");
  const allRobots = new Set([...pageRobots, ...headerRobots]);
  const linkSummary = inspectExternalAnchors(html, final);
  const details = {
    ...base,
    finalUrl: final.toString(),
    canonicalUrl,
    ...linkSummary
  };

  if (allRobots.has("noindex") || allRobots.has("none")) {
    return { classification: "non_indexable", reason: "page_robots_noindex", ...details };
  }
  if (canonical.status === "ambiguous") return { classification: "unknown", reason: "canonical_ambiguous", ...details };
  if (canonicalUrl && !sameComparableUrl(canonicalUrl, final.toString())) {
    return { classification: "non_indexable", reason: "canonical_not_self_referential", ...details };
  }
  if (evidence.robots?.error) return { classification: "unknown", reason: "robots_unavailable", ...details };
  if (evidence.robots?.status !== undefined && evidence.robots.status !== 404) {
    if (evidence.robots.status < 200 || evidence.robots.status >= 300) {
      return { classification: "unknown", reason: `robots_http_${evidence.robots.status}`, ...details };
    }
    if (robotsDisallowsPath(evidence.robots.text ?? "", `${final.pathname}${final.search}`)) {
      return { classification: "non_indexable", reason: "robots_disallow", ...details };
    }
  }
  if (evidence.robots?.status === undefined) return { classification: "unknown", reason: "robots_evidence_missing", ...details };
  if (linkSummary.externalLinks === 0) return { classification: "unknown", reason: "external_anchor_missing", ...details };
  if (allRobots.has("nofollow") || allRobots.has("none") || linkSummary.strictExternalLinks === 0) {
    return { classification: "nofollow", reason: "external_anchors_rel_blocked", ...details };
  }
  return { classification: "external_dofollow_present", reason: "indexable_self_canonical_external_dofollow_present", ...details };
}

export function inspectExternalAnchors(html: string, pageUrl: URL) {
  let externalLinks = 0;
  let strictExternalLinks = 0;
  let nofollowExternalLinks = 0;
  const hosts = new Set<string>();
  for (const tag of html.matchAll(/<a\b([^>]*)>/gi)) {
    const attributes = tag[1] ?? "";
    const href = readHtmlAttribute(attributes, "href");
    const target = safeHttpUrl(href, pageUrl);
    if (!target || sameSiteOwnerHost(pageUrl.hostname, target.hostname) || isNonPlacementExternalHost(target.hostname)) continue;
    externalLinks += 1;
    hosts.add(normalizeHostname(target.hostname));
    const rel = new Set(directiveTokens(readHtmlAttribute(attributes, "rel")));
    if ([...BLOCKED_REL].some((token) => rel.has(token))) nofollowExternalLinks += 1;
    else strictExternalLinks += 1;
  }
  return {
    externalLinks,
    strictExternalLinks,
    nofollowExternalLinks,
    sampleExternalHosts: [...hosts].sort().slice(0, 10)
  };
}

export function sameSiteOwnerHost(left: string, right: string) {
  const normalizedLeft = normalizeHostname(left);
  const normalizedRight = normalizeHostname(right);
  if (!normalizedLeft || !normalizedRight) return false;
  if (normalizedLeft === normalizedRight) return true;
  return registrableHostname(normalizedLeft) === registrableHostname(normalizedRight);
}

export function normalizedPublicExampleKey(input: string) {
  const url = safeHttpUrl(input);
  if (!url) return null;
  url.hash = "";
  const host = normalizeHostname(url.hostname);
  const port = url.port && !((url.protocol === "http:" && url.port === "80") || (url.protocol === "https:" && url.port === "443"))
    ? `:${url.port}`
    : "";
  const path = url.pathname.replace(/\/+$/, "") || "/";
  return `${host}${port}${path}${url.search}`;
}

function normalizePublicExampleUrl(input: string) {
  const url = safeHttpUrl(input.trim());
  if (!url) return null;
  url.hash = "";
  url.hostname = normalizeHostname(url.hostname);
  if ((url.protocol === "http:" && url.port === "80") || (url.protocol === "https:" && url.port === "443")) url.port = "";
  if (url.pathname !== "/") url.pathname = url.pathname.replace(/\/+$/, "");
  return url.toString();
}

function registrableHostname(hostname: string) {
  for (const suffix of PRIVATE_SUFFIXES) {
    if (hostname === suffix) return suffix;
    if (hostname.endsWith(`.${suffix}`)) {
      const prefix = hostname.slice(0, -suffix.length - 1).split(".").at(-1);
      return prefix ? `${prefix}.${suffix}` : suffix;
    }
  }
  const labels = hostname.split(".").filter(Boolean);
  if (labels.length <= 2) return hostname;
  const last = labels.at(-1)!;
  const second = labels.at(-2)!;
  const take = last.length === 2 && COMMON_SECOND_LEVEL_SUFFIXES.has(second) && labels.length >= 3 ? 3 : 2;
  return labels.slice(-take).join(".");
}

function extractCanonicalUrl(html: string, pageUrl: URL) {
  const canonicalTags = [...html.matchAll(/<link\b([^>]*)>/gi)]
    .map((match) => match[1] ?? "")
    .filter((attributes) => directiveTokens(readHtmlAttribute(attributes, "rel")).includes("canonical"));
  if (canonicalTags.length === 0) return { status: "missing" as const, url: null };
  if (canonicalTags.length !== 1) return { status: "ambiguous" as const, url: null };
  const url = safeHttpUrl(readHtmlAttribute(canonicalTags[0], "href"), pageUrl)?.toString() ?? null;
  return url ? { status: "present" as const, url } : { status: "ambiguous" as const, url: null };
}

function extractRobotsDirectives(html: string) {
  const directives = new Set<string>();
  for (const tag of html.matchAll(/<meta\b([^>]*)>/gi)) {
    const attributes = tag[1] ?? "";
    const name = readHtmlAttribute(attributes, "name").toLowerCase();
    if (!["robots", "googlebot", "bingbot"].includes(name)) continue;
    directiveTokens(readHtmlAttribute(attributes, "content")).forEach((token) => directives.add(token));
  }
  return directives;
}

function directiveTokens(input: string) {
  return input.toLowerCase().split(/[\s,;]+/).filter(Boolean);
}

function readHtmlAttribute(attributes: string, name: string) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = attributes.match(new RegExp(`\\b${escaped}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"));
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? "";
}

function sameComparableUrl(left: string, right: string) {
  return normalizedPublicExampleKey(left) === normalizedPublicExampleKey(right);
}

function isChallengeResponse(status: number, html: string) {
  const strongPageSignal = /<title[^>]*>[^<]*(?:just a moment|attention required|checking your browser)|cf-chl-|challenge-platform|ddos-guard/i.test(html);
  if (strongPageSignal) return true;
  if (![401, 403, 429, 503].includes(status)) return false;
  return /cloudflare|captcha|checking your browser|ddos-guard|just a moment|verify (?:you are )?human|attention required|access denied/i.test(html);
}

function isPrivateOrChallengeRoute(url: URL) {
  const value = `${url.pathname}${url.search}`.toLowerCase();
  return /(?:^|\/)(?:login|log-in|signin|sign-in|signup|sign-up|register|challenge|captcha|auth)(?:\/|$|\?)|[?&](?:action|do|mode)=(?:login|register|auth)/.test(value);
}

function isNonPlacementExternalHost(hostname: string) {
  const host = normalizeHostname(hostname);
  return NON_PLACEMENT_HOSTS.some((candidate) => host === candidate || host.endsWith(`.${candidate}`));
}

function normalizeHostname(input: string) {
  return domainToASCII(input.trim().toLowerCase().replace(/^www\./, ""));
}

function safeHttpUrl(input: string, base?: URL) {
  try {
    const url = new URL(input, base);
    return ["http:", "https:"].includes(url.protocol) ? url : null;
  } catch {
    return null;
  }
}
