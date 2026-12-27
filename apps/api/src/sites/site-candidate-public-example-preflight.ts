import {
  candidatePlacementFamilyFingerprint,
  workbookExampleUrlsFromCandidate,
  type WorkbookQueuePriorityCandidate
} from "./site-candidate-workbook-priority";
import {
  hasCoherentExactWorkbookInstruction,
  hasSelfContainedExactWorkbookRecipe
} from "./workbook-instruction-route-coherence";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { resolvePublicCandidateUrl } from "./learning-candidate-preflight";
import {
  classifyAnonymousForumPublicProfileResponse,
  exactForumPublicProfileExamples,
  exactForumPublicProfileFamily,
  isExactForumPublicProfileUrl,
  missingAnonymousForumPublicProfilePreflight,
  type AnonymousForumPublicProfilePreflight,
  type ExactForumPublicProfileFamily
} from "./forum-public-profile-preflight";

export const PUBLIC_EXAMPLE_PREFLIGHT_PREFIX = "network_preflight:public_example";

export interface CandidatePublicExamplePreflightOutcome {
  blockingReasons: string[];
  historicalWarnings: string[];
  liveEvidence: CandidatePublicExampleLiveEvidence[];
  anonymousForumPublicProfilePreflight?: AnonymousForumPublicProfilePreflight;
}

export interface CandidatePublicExampleLiveEvidence {
  requestedUrl: string;
  finalUrl: string;
  checkedAt: string;
  routePreserved: true;
  publicLinkClass: "strict_dofollow" | "public_nofollow" | "non_indexable";
  externalLinkObserved: true;
  strictExternalLinkObserved: boolean;
  robotsAllowed: boolean;
}

export async function getCandidatePublicExamplePreflightReasons(
  candidate: WorkbookQueuePriorityCandidate,
  options: PublicExamplePreflightOptions = {}
) {
  return (await getCandidatePublicExamplePreflightOutcome(candidate, options)).blockingReasons;
}

/**
 * A workbook example proves historical placement, not that its old public URL
 * will still be readable without a session.  When the workbook also contains
 * a high-confidence, explicit registration/edit/submit route, an unavailable
 * old example is retained as evidence warning and must not prevent the live
 * route from reaching read-only browser preflight.
 */
export async function getCandidatePublicExamplePreflightOutcome(
  candidate: WorkbookQueuePriorityCandidate,
  options: PublicExamplePreflightOptions = {}
): Promise<CandidatePublicExamplePreflightOutcome> {
  const fingerprint = candidatePlacementFamilyFingerprint(candidate);
  const examples = workbookExampleUrlsFromCandidate(candidate);
  const forumFamily = exactForumPublicProfileFamily(candidate.analysis);
  const exactForumExamples = forumFamily ? exactForumPublicProfileExamples(candidate, forumFamily) : [];
  let forumProfilePreflight = forumFamily && exactForumExamples.length === 0
    ? missingAnonymousForumPublicProfilePreflight(forumFamily)
    : undefined;
  const requiresReadBlogExample = fingerprint === "read_blog_family:content:email_password" || fingerprint === "read_blog_family:content";
  const exampleUrls = requiresReadBlogExample
    ? examples.filter(isReadBlogPublicUrl)
    : forumFamily
      ? [...exactForumExamples, ...examples.filter((url) => !exactForumExamples.includes(url))]
      : examples;
  if (requiresReadBlogExample && exampleUrls.length === 0) {
    return classifyExampleReasons(candidate, [`${PUBLIC_EXAMPLE_PREFLIGHT_PREFIX}_missing:${normalizeDomain(candidate.domain)}`]);
  }
  if (exampleUrls.length === 0) {
    return withAnonymousForumPublicProfilePreflight(
      { blockingReasons: [], historicalWarnings: [], liveEvidence: [] },
      forumProfilePreflight
    );
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 8_000;
  const fetchHop = options.fetchImpl
    ? createInjectedPublicFetchHop(fetchImpl, timeoutMs, options.assertPublicUrl ?? (async (url) => resolvePublicCandidateUrl(url)))
    : (url: string) => fetchPinnedPublicUrl(url, timeoutMs);
  const reasons: string[] = [];
  for (const exampleUrl of exampleUrls.slice(0, 3)) {
    const result = await checkPublicExampleUrl(
      exampleUrl,
      candidate.domain,
      requiresReadBlogExample,
      fetchHop,
      forumFamily && isExactForumPublicProfileUrl(exampleUrl, forumFamily) ? forumFamily : undefined
    );
    forumProfilePreflight = preferAnonymousForumPublicProfilePreflight(forumProfilePreflight, result.anonymousForumPublicProfilePreflight);
    if (result.evidence) {
      return withAnonymousForumPublicProfilePreflight(
        { blockingReasons: [], historicalWarnings: [], liveEvidence: [result.evidence] },
        forumProfilePreflight
      );
    }
    reasons.push(result.reason);
  }
  return withAnonymousForumPublicProfilePreflight(
    classifyExampleReasons(candidate, [reasons[0]]),
    forumProfilePreflight
  );
}

interface PublicExamplePreflightOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  assertPublicUrl?: (url: string) => Promise<unknown>;
}

function classifyExampleReasons(candidate: WorkbookQueuePriorityCandidate, reasons: string[]): CandidatePublicExamplePreflightOutcome {
  if (hasExplicitWorkbookInstructionRoute(candidate)) {
    return { blockingReasons: [], historicalWarnings: reasons, liveEvidence: [] };
  }
  return { blockingReasons: reasons, historicalWarnings: [], liveEvidence: [] };
}

function hasExplicitWorkbookInstructionRoute(candidate: WorkbookQueuePriorityCandidate) {
  const analysis = readRecord(candidate.analysis);
  const evidence = readRecord(analysis?.workbookInstructionEvidence);
  const schema = candidate.resolvedSchema ?? candidate.draftSchema ?? candidate.scenario?.schema;
  const recipe = readRecord(readRecord(schema)?.placementRecipe);
  return evidence
    ? hasCoherentExactWorkbookInstruction(evidence, recipe)
    : hasSelfContainedExactWorkbookRecipe(recipe);
}

async function checkPublicExampleUrl(
  exampleUrl: string,
  candidateDomain: string,
  requiresReadBlogExample: boolean,
  fetchHop: PublicFetchHop,
  forumFamily?: ExactForumPublicProfileFamily
): Promise<{
  reason: string;
  evidence?: CandidatePublicExampleLiveEvidence;
  anonymousForumPublicProfilePreflight?: AnonymousForumPublicProfilePreflight;
}> {
  try {
    const { response, finalUrl } = await fetchPublicWithRedirects(exampleUrl, fetchHop);
    const host = normalizeDomain(finalUrl?.hostname ?? candidateDomain);
    const html = await response.text().catch(() => "");
    const anonymousForumPublicProfilePreflight = forumFamily && finalUrl
      ? classifyAnonymousForumPublicProfileResponse({
          family: forumFamily,
          requestedUrl: exampleUrl,
          finalUrl: finalUrl.toString(),
          httpStatus: response.status,
          html
        })
      : undefined;
    if (!response.ok) {
      return {
        reason: `${PUBLIC_EXAMPLE_PREFLIGHT_PREFIX}_http_${response.status}:${host}`,
        anonymousForumPublicProfilePreflight
      };
    }
    if (!finalUrl || !isSamePublicExampleRoute(exampleUrl, finalUrl.toString(), requiresReadBlogExample)) {
      return {
        reason: `${PUBLIC_EXAMPLE_PREFLIGHT_PREFIX}_redirected:${host}`,
        anonymousForumPublicProfilePreflight
      };
    }
    const headerRobots = robotsDirectives(response.headers.get("x-robots-tag") ?? "");
    const metaRobots = metaRobotsDirectives(html);
    const pageRobots = new Set([...headerRobots, ...metaRobots]);
    const links = inspectPublicExternalLinks(html, finalUrl);
    if (!links.hasExternalLink) {
      return {
        reason: `${PUBLIC_EXAMPLE_PREFLIGHT_PREFIX}_link_missing:${host}`,
        anonymousForumPublicProfilePreflight
      };
    }
    const robotsStatus = await publicRouteRobotsStatus(finalUrl, fetchHop);
    const pageNoindex = pageRobots.has("noindex") || pageRobots.has("none");
    if (robotsStatus === "unknown" && !pageNoindex) {
      return {
        reason: `${PUBLIC_EXAMPLE_PREFLIGHT_PREFIX}_robots_unavailable:${host}`,
        anonymousForumPublicProfilePreflight
      };
    }
    const publicLinkClass = pageNoindex || robotsStatus === "blocked"
      ? "non_indexable"
      : pageRobots.has("nofollow") || pageRobots.has("none") || !links.hasStrictLink
      ? "public_nofollow"
      : "strict_dofollow";
    return {
      reason: "",
      anonymousForumPublicProfilePreflight,
      evidence: {
        requestedUrl: exampleUrl,
        finalUrl: finalUrl.toString(),
        checkedAt: new Date().toISOString(),
        routePreserved: true,
        publicLinkClass,
        externalLinkObserved: true,
        strictExternalLinkObserved: links.hasStrictLink,
        robotsAllowed: robotsStatus === "allowed"
      }
    };
  } catch {
    return {
      reason: `${PUBLIC_EXAMPLE_PREFLIGHT_PREFIX}_unreachable:${normalizeDomain(candidateDomain)}`,
      ...(forumFamily
        ? {
            anonymousForumPublicProfilePreflight: classifyAnonymousForumPublicProfileResponse({
              family: forumFamily,
              requestedUrl: exampleUrl,
              finalUrl: exampleUrl,
              httpStatus: 599,
              html: ""
            })
          }
        : {})
    };
  }
}

function withAnonymousForumPublicProfilePreflight(
  outcome: CandidatePublicExamplePreflightOutcome,
  evidence: AnonymousForumPublicProfilePreflight | undefined
): CandidatePublicExamplePreflightOutcome {
  return evidence ? { ...outcome, anonymousForumPublicProfilePreflight: evidence } : outcome;
}

function preferAnonymousForumPublicProfilePreflight(
  current: AnonymousForumPublicProfilePreflight | undefined,
  next: AnonymousForumPublicProfilePreflight | undefined
) {
  if (!next) return current;
  if (!current) return next;
  const priority: Record<AnonymousForumPublicProfilePreflight["status"], number> = {
    public: 3,
    persisted_only_not_public: 3,
    login_wall: 2,
    inconclusive: 1,
    missing_example: 0
  };
  return priority[next.status] > priority[current.status] ? next : current;
}

function isSamePublicExampleRoute(exampleUrl: string, finalUrl: string, requiresReadBlogExample: boolean) {
  const expected = safeUrl(exampleUrl);
  const actual = safeUrl(finalUrl);
  if (!expected || !actual) return false;
  if (normalizeDomain(expected.hostname) !== normalizeDomain(actual.hostname)) return false;
  if (requiresReadBlogExample) return isReadBlogPublicUrl(actual.toString());
  if (isPrivateRoute(actual)) return false;
  return actual.pathname !== "/" || expected.pathname === "/";
}

function isPrivateRoute(url: URL) {
  const pathAndQuery = `${url.pathname}${url.search}`.toLowerCase();
  return /(?:^|\/)(?:login|log-in|signin|sign-in|signup|sign-up|register|account|accounts|settings|preferences|dashboard|admin|wp-admin|edit|profile\/edit|contact|search)(?:\/|$|\?)|[?&](?:action|do|mode)=(?:login|register|edit|settings|account|preferences)/.test(
    pathAndQuery
  );
}

function inspectPublicExternalLinks(html: string, pageUrl: URL) {
  let hasExternalLink = false;
  let hasStrictLink = false;
  const anchorPattern = /<a\b([^>]*)>/gi;
  for (const match of html.matchAll(anchorPattern)) {
    const attributes = match[1] ?? "";
    const hrefMatch = attributes.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    if (!hrefMatch) continue;
    const href = hrefMatch[1] ?? hrefMatch[2] ?? hrefMatch[3];
    const target = safeUrl(href);
    if (!target || !/^https?:$/.test(target.protocol)) continue;
    if (normalizeDomain(target.hostname) === normalizeDomain(pageUrl.hostname)) continue;
    if (isNonPlacementExternalHost(target.hostname)) continue;
    hasExternalLink = true;
    const relMatch = attributes.match(/\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const relTokens = (relMatch?.[1] ?? relMatch?.[2] ?? relMatch?.[3] ?? "").toLowerCase().split(/\s+/).filter(Boolean);
    if (!relTokens.some((token) => ["nofollow", "ugc", "sponsored"].includes(token))) hasStrictLink = true;
  }
  return { hasExternalLink, hasStrictLink };
}

function metaRobotsDirectives(html: string) {
  const directives = new Set<string>();
  const metaPattern = /<meta\b([^>]*)>/gi;
  for (const match of html.matchAll(metaPattern)) {
    const attributes = match[1] ?? "";
    const name = readHtmlAttribute(attributes, "name").toLowerCase();
    if (!["robots", "googlebot", "bingbot"].includes(name)) continue;
    for (const directive of robotsDirectives(readHtmlAttribute(attributes, "content"))) directives.add(directive);
  }
  return directives;
}

function readHtmlAttribute(attributes: string, name: string) {
  const match = attributes.match(new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"));
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? "";
}

function robotsDirectives(value: string) {
  return new Set(value.toLowerCase().split(/[\s,;]+/).filter(Boolean));
}

async function publicRouteRobotsStatus(
  pageUrl: URL,
  fetchHop: PublicFetchHop
) {
  try {
    const robotsUrl = new URL("/robots.txt", pageUrl.origin);
    const { response } = await fetchPublicWithRedirects(robotsUrl.toString(), fetchHop);
    if (response.status === 404) return "allowed" as const;
    if (!response.ok) return "unknown" as const;
    return robotsDisallowsPath(await response.text(), `${pageUrl.pathname}${pageUrl.search}`)
      ? "blocked" as const
      : "allowed" as const;
  } catch {
    return "unknown" as const;
  }
}

async function fetchPublicWithRedirects(
  input: string,
  fetchHop: PublicFetchHop
) {
  let currentUrl = input;
  for (let redirects = 0; redirects <= 5; redirects += 1) {
    const response = await fetchHop(currentUrl);
    const responseUrl = response.url || currentUrl;
    const location = response.headers.get("location");
    if (response.status < 300 || response.status >= 400 || !location) {
      return { response, finalUrl: new URL(responseUrl) };
    }
    if (redirects === 5) throw new Error("Too many public-example redirects");
    currentUrl = new URL(location, currentUrl).toString();
  }
  throw new Error("Public-example request did not return a response");
}

type PublicFetchHop = (url: string) => Promise<Response>;

function createInjectedPublicFetchHop(
  fetchImpl: typeof fetch,
  timeoutMs: number,
  assertPublicUrl: (url: string) => Promise<unknown>
): PublicFetchHop {
  return async (url) => {
    await assertPublicUrl(url);
    const response = await fetchImpl(url, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { "user-agent": "VeriFlow-Public-Example-Preflight/1.0" }
    });
    await assertPublicUrl(response.url || url);
    return response;
  };
}

/** Resolves once and connects to that exact public IP while preserving Host/SNI. */
export async function fetchPinnedPublicUrl(input: string, timeoutMs: number): Promise<Response> {
  const resolved = await resolvePublicCandidateUrl(input);
  const address = resolved.addresses[0];
  if (!address) throw new Error("Public URL did not resolve");
  const url = resolved.url;
  const requestImpl = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise<Response>((resolve, reject) => {
    const request = requestImpl(buildPinnedPublicRequestOptions(url, address.address), (incoming) => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      incoming.on("data", (chunk: Buffer | string) => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        bytes += buffer.length;
        if (bytes > 2_000_000) {
          request.destroy(new Error("Public-example response exceeded 2 MB"));
          return;
        }
        chunks.push(buffer);
      });
      incoming.on("end", () => {
        const headers = new Headers();
        for (const [name, rawValue] of Object.entries(incoming.headers)) {
          for (const value of Array.isArray(rawValue) ? rawValue : rawValue === undefined ? [] : [rawValue]) {
            headers.append(name, value);
          }
        }
        const response = new Response(Buffer.concat(chunks), {
          status: incoming.statusCode ?? 500,
          statusText: incoming.statusMessage,
          headers
        });
        Object.defineProperty(response, "url", { value: url.toString() });
        resolve(response);
      });
      incoming.on("error", reject);
    });
    request.setTimeout(timeoutMs, () => request.destroy(new Error(`Public-example timeout after ${timeoutMs}ms`)));
    request.on("error", reject);
    request.end();
  });
}

export function buildPinnedPublicRequestOptions(url: URL, address: string) {
  return {
    protocol: url.protocol,
    hostname: address,
    port: url.port || undefined,
    path: `${url.pathname}${url.search}`,
    method: "GET",
    ...(url.protocol === "https:" ? { servername: url.hostname } : {}),
    headers: {
      host: url.host,
      "user-agent": "VeriFlow-Public-Example-Preflight/1.0",
      accept: "text/html,text/plain;q=0.9,*/*;q=0.1",
      "accept-encoding": "identity"
    }
  };
}

function robotsDisallowsPath(robots: string, path: string) {
  const groups: Array<{ agents: string[]; rules: Array<{ allow: boolean; pattern: string }> }> = [];
  let group: { agents: string[]; rules: Array<{ allow: boolean; pattern: string }> } | null = null;
  for (const rawLine of robots.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const separator = line.indexOf(":");
    if (separator < 0) continue;
    const key = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();
    if (key === "user-agent") {
      if (!group || group.rules.length > 0) {
        group = { agents: [], rules: [] };
        groups.push(group);
      }
      group.agents.push(value.toLowerCase());
      continue;
    }
    if ((key === "allow" || key === "disallow") && group && value) {
      group.rules.push({ allow: key === "allow", pattern: value });
    }
  }

  const rules = groups
    .filter((candidate) => candidate.agents.some((agent) => agent === "*" || agent.includes("googlebot") || agent.includes("bingbot")))
    .flatMap((candidate) => candidate.rules)
    .filter((rule) => robotsPatternMatches(rule.pattern, path))
    .sort((left, right) => right.pattern.length - left.pattern.length);
  return rules[0]?.allow === false;
}

function robotsPatternMatches(pattern: string, path: string) {
  const anchored = pattern.endsWith("$");
  const source = pattern.replace(/\$$/, "").split("*").map(escapeRegExp).join(".*");
  return new RegExp(`^${source}${anchored ? "$" : ""}`).test(path);
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isNonPlacementExternalHost(hostname: string) {
  const host = normalizeDomain(hostname);
  return [
    "facebook.com",
    "twitter.com",
    "x.com",
    "instagram.com",
    "linkedin.com",
    "pinterest.com",
    "youtube.com",
    "tiktok.com",
    "google.com",
    "googletagmanager.com",
    "google-analytics.com",
    "doubleclick.net",
    "cloudflare.com"
  ].some((domain) => host === domain || host.endsWith(`.${domain}`));
}

function isReadBlogPublicUrl(rawUrl: string) {
  const parsed = safeUrl(rawUrl);
  return Boolean(parsed?.pathname.split("/").filter(Boolean).some((segment) => segment.toLowerCase() === "read-blog"));
}

function safeUrl(rawUrl: string | undefined) {
  try {
    return rawUrl ? new URL(rawUrl) : null;
  } catch {
    return null;
  }
}

function readRecord(input: unknown): Record<string, unknown> | null {
  return input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : null;
}

function stringArray(input: unknown) {
  return Array.isArray(input) ? input.filter((value): value is string => typeof value === "string" && value.trim().length > 0) : [];
}

function normalizeDomain(domain: string) {
  return domain.toLowerCase().replace(/^www\./, "");
}
