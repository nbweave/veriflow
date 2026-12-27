import type { PublicLinkClass } from "@prisma/client";
import { isSearchResultPlacementUrl } from "./learning-placement-validation";

export interface LearningPublicLinkEvidence {
  placedUrl: string;
  finalUrl: string;
  targetUrl: string;
  expectedAnchor?: string | null;
  httpStatus: number;
  contentType: string;
  xRobotsTag: string;
  metaRobots: string[];
  canonicalUrl?: string | null;
  links: Array<{ href: string; rel?: string | null; text?: string | null }>;
  robots: { status?: number; text?: string; error?: string };
}

export type PublicLinkClassification = PublicLinkClass;

export interface LearningPublicLinkVerification {
  ok: boolean;
  classification: PublicLinkClassification;
  cooldown?: boolean;
  reason: string;
}

const BLOCKED_REL = new Set(["nofollow", "ugc", "sponsored"]);

export function evaluateLearningPublicLinkEvidence(
  evidence: LearningPublicLinkEvidence
): LearningPublicLinkVerification {
  if (evidence.httpStatus === 429 || evidence.httpStatus >= 500) {
    return { ok: false, classification: "blocked", cooldown: true, reason: `Delayed verification HTTP ${evidence.httpStatus}` };
  }
  if (evidence.httpStatus < 200 || evidence.httpStatus >= 300) {
    return { ok: false, classification: "blocked", reason: `Delayed verification HTTP ${evidence.httpStatus}` };
  }
  if (!/^text\/html\b/i.test(evidence.contentType.trim())) {
    return { ok: false, classification: "blocked", reason: "Delayed verification final response is not HTML" };
  }

  const placed = safeUrl(evidence.placedUrl);
  const final = safeUrl(evidence.finalUrl);
  const canonical = evidence.canonicalUrl ? safeUrl(evidence.canonicalUrl) : null;
  const exactOrSafeCanonicalRedirect = Boolean(placed && final && (
    normalizeExactPlacementUrl(placed) === normalizeExactPlacementUrl(final) ||
    placed.hostname.toLowerCase() === final.hostname.toLowerCase() && canonical && isStandardHttpsUrl(canonical) && normalizeComparableUrl(canonical) === normalizeComparableUrl(final)
  ));
  if (!placed || !final || !isStandardHttpsUrl(placed) || !isStandardHttpsUrl(final) || !exactOrSafeCanonicalRedirect) {
    return { ok: false, classification: "blocked", reason: "Delayed verification left the exact HTTPS placement URL" };
  }
  if (isSearchResultPlacementUrl(final.toString())) {
    return { ok: false, classification: "blocked", reason: "Delayed verification ended on a search-result URL" };
  }
  if (isPrivateOrChallengeRoute(final)) {
    return { ok: false, classification: "blocked", reason: "Delayed verification encountered an auth or challenge route" };
  }
  let nonIndexableReason = hasNoindexDirective(evidence.xRobotsTag) || evidence.metaRobots.some(hasNoindexDirective)
    ? "Delayed verification page is blocked by robots directives"
    : null;
  const pageNofollow = hasNofollowDirective(evidence.xRobotsTag) || evidence.metaRobots.some(hasNofollowDirective);

  if (evidence.canonicalUrl) {
    if (
      !canonical ||
      !isStandardHttpsUrl(canonical) ||
      normalizeComparableUrl(canonical) !== normalizeComparableUrl(final)
    ) {
      nonIndexableReason ??= "Delayed verification canonical is not self-referential";
    }
  }

  if (evidence.robots.error) {
    return { ok: false, classification: "blocked", cooldown: true, reason: `Delayed verification robots.txt failed: ${evidence.robots.error}` };
  }
  if (evidence.robots.status !== undefined && evidence.robots.status !== 404) {
    if (evidence.robots.status < 200 || evidence.robots.status >= 300) {
      return { ok: false, classification: "blocked", cooldown: true, reason: `Delayed verification robots.txt HTTP ${evidence.robots.status}` };
    }
    if (robotsDisallowsPath(evidence.robots.text ?? "", `${final.pathname}${final.search}`)) {
      nonIndexableReason ??= "Delayed verification placement path is blocked by robots.txt";
    }
  }

  const targetUrl = safeUrl(evidence.targetUrl);
  if (!targetUrl || !isStandardHttpUrl(targetUrl)) {
    return { ok: false, classification: "blocked", reason: "Target URL is not a standard HTTP(S) URL" };
  }
  const target = normalizeComparableUrl(targetUrl);
  const expectedAnchor = normalizeText(evidence.expectedAnchor ?? "");
  const matchingLinks = evidence.links.filter((link) => {
    const href = safeUrl(link.href);
    return Boolean(href && isStandardHttpUrl(href) && normalizeComparableUrl(href) === target);
  });
  if (matchingLinks.length === 0) {
    return { ok: false, classification: "blocked", reason: "Target link is absent during delayed clean-context verification" };
  }
  const anchorMatchingLinks = expectedAnchor
    ? matchingLinks.filter((link) => normalizeText(link.text ?? "") === expectedAnchor)
    : matchingLinks;
  if (anchorMatchingLinks.length === 0) {
    return { ok: false, classification: "blocked", reason: "Target link has the wrong anchor" };
  }
  if (nonIndexableReason) {
    return { ok: true, classification: "non_indexable", reason: nonIndexableReason };
  }
  const strictLink = anchorMatchingLinks.find((link) => {
    const rel = new Set((link.rel ?? "").toLowerCase().split(/\s+/).filter(Boolean));
    if ([...BLOCKED_REL].some((token) => rel.has(token))) return false;
    return true;
  });
  if (!strictLink) {
    const allMatchingLinksHaveBlockedRel = anchorMatchingLinks.every(linkHasBlockedRel);
    if (pageNofollow || allMatchingLinksHaveBlockedRel) {
      return { ok: true, classification: "public_nofollow", reason: "Target link has a blocked rel" };
    }
    return { ok: false, classification: "blocked", reason: "Target link public classification could not be determined" };
  }
  if (pageNofollow) {
    return { ok: true, classification: "public_nofollow", reason: "Page robots directives mark outgoing links as nofollow" };
  }
  return { ok: true, classification: "strict_dofollow", reason: "verified" };
}

export function robotsDisallowsPath(robots: string, path: string) {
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
    } else if ((key === "allow" || key === "disallow") && group && value) {
      group.rules.push({ allow: key === "allow", pattern: value });
    }
  }
  const googlebot = "googlebot";
  const specificity = groups.map((candidate) => Math.max(
    -1,
    ...candidate.agents.map((agent) => agent.length > 0 && agent !== "*" && googlebot.includes(agent) ? agent.length : -1)
  ));
  const mostSpecific = Math.max(-1, ...specificity);
  const applicableGroups = mostSpecific >= 0
    ? groups.filter((_candidate, index) => specificity[index] === mostSpecific)
    : groups.filter((candidate) => candidate.agents.includes("*"));
  const matching = applicableGroups
    .flatMap((candidate) => candidate.rules)
    .filter((rule) => robotsPatternMatches(rule.pattern, path))
    .sort((left, right) => right.pattern.length - left.pattern.length || Number(right.allow) - Number(left.allow));
  return matching[0]?.allow === false;
}

function robotsPatternMatches(pattern: string, path: string) {
  const anchored = pattern.endsWith("$");
  const source = pattern.replace(/\$$/, "").split("*").map(escapeRegExp).join(".*");
  return new RegExp(`^${source}${anchored ? "$" : ""}`).test(path);
}

function hasNoindexDirective(value: string) {
  return robotsDirectiveTokens(value).some((token) => token === "noindex" || token === "none");
}

function hasNofollowDirective(value: string) {
  return robotsDirectiveTokens(value).some((token) => token === "nofollow" || token === "none");
}

function robotsDirectiveTokens(value: string) {
  return value.toLowerCase().split(/[\s,;]+/).filter(Boolean);
}

function linkHasBlockedRel(link: { rel?: string | null }) {
  const rel = new Set((link.rel ?? "").toLowerCase().split(/\s+/).filter(Boolean));
  return [...BLOCKED_REL].some((token) => rel.has(token));
}

function isPrivateOrChallengeRoute(url: URL) {
  const path = `${url.pathname}${url.search}`.toLowerCase();
  return /(?:^|\/)(?:login|log-in|signin|sign-in|register|challenge|captcha|auth|dashboard|settings|admin)(?:\/|$|\?)|(?:^|\/)account(?:\/|$|\?)|[?&](?:action|do|mode)=(?:login|register|auth)/.test(path);
}

function normalizeComparableUrl(url: URL) {
  url.hash = "";
  return `${url.protocol}//${normalizeHost(url.hostname)}${url.port ? `:${url.port}` : ""}${normalizeTrailingSlash(url.pathname)}${url.search}`;
}

function normalizeExactPlacementUrl(url: URL) {
  const normalized = new URL(url.toString());
  normalized.hash = "";
  return `${normalized.protocol}//${normalized.hostname.toLowerCase()}${normalizeTrailingSlash(normalized.pathname)}${normalized.search}`;
}

function normalizeTrailingSlash(pathname: string) {
  return pathname.replace(/\/+$/, "") || "/";
}

function normalizeText(input: string) {
  return input.replace(/\s+/g, " ").trim();
}

function normalizeHost(input: string) {
  return input.toLowerCase().replace(/^www\./, "");
}

function isStandardHttpsUrl(url: URL) {
  return url.protocol === "https:" && !url.username && !url.password && !url.port;
}

function isStandardHttpUrl(url: URL) {
  return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password && !url.port;
}

function safeUrl(input: string) {
  try {
    const url = new URL(input);
    return ["http:", "https:"].includes(url.protocol) ? url : null;
  } catch {
    return null;
  }
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
