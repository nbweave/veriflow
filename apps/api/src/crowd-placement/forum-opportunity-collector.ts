import { normalizeDomain } from "@veriflow/shared";
import { CrowdOpportunityAction } from "@prisma/client";
import { robotsTxtDisallows } from "../discovery/discovery-filter";
import {
  safeDiscoveryFetchText,
  type SafeDiscoveryHttpResponse
} from "../discovery/safe-discovery-http";
import { normalizeForumUrl, stableHash } from "./crowd-placement-policy";

const COLLECTOR_USER_AGENT = "VeriFlowCrowdCollector/0.1";
const COLLECTOR_TOTAL_DEADLINE_MS = 5 * 60_000;
const SUPPORTED_ENGINES = new Set(["discourse", "phpbb", "xenforo", "vbulletin", "mybb", "smf", "wordpress"]);
const FORUM_LINK_PATTERN = /(?:thread|topic|forum|board|categor|discussion|viewtopic|viewforum|showthread|t\/|c\/)/iu;
const TERMS_LINK_PATTERN = /(?:terms|tos|policy|policies|guidelines|rules|правил|услов|политик)/iu;

export interface ForumCollectorInput {
  siteDomain: string;
  seedUrls: string[];
  targetUrl: string;
  targetAnchor?: string | null;
  targetDescription?: string | null;
  maxPages?: number;
  maxDepth?: number;
  timeoutMs?: number;
}

export interface ForumCollectorCandidate {
  canonicalUrl: string;
  contextType: "thread" | "category";
  engine: string;
  engineSupported: boolean;
  recommendedAction: CrowdOpportunityAction;
  formAvailable: boolean;
  isLocked: boolean;
  captchaDetected: boolean;
  relevantThreadFound: boolean;
  title?: string;
  contextExcerpt?: string;
  language?: string;
  activityAt?: string;
  moderationState?: string;
  relevanceScore: number;
  confidence: number;
  termsPolicyHash: string;
  termsPolicyObserved: boolean;
  analyzerVersion: string;
  evidence: Record<string, unknown>;
  riskFlags: string[];
}

export interface ForumCollectorResult {
  candidates: ForumCollectorCandidate[];
  summary: {
    mode: "read_only";
    pagesRequested: number;
    pagesAnalyzed: number;
    candidatePages: number;
    skipped: Record<string, number>;
    termsPolicyObserved: boolean;
    termsPolicyUrl?: string;
    limits: { maxPages: number; maxDepth: number; timeoutMs: number; totalDeadlineMs: number };
  };
}

export interface ForumCollectorDependencies {
  fetchText?: typeof safeDiscoveryFetchText;
}

interface CollectedPage {
  url: string;
  title?: string;
  text: string;
  engine: string;
  contextType?: "thread" | "category";
  replyAvailable: boolean;
  topicAvailable: boolean;
  isLocked: boolean;
  captchaDetected: boolean;
  moderationState?: string;
  language?: string;
  activityAt?: string;
  links: string[];
  posts: Array<{ excerpt: string; contentHash: string }>;
}

export async function collectForumOpportunities(
  input: ForumCollectorInput,
  dependencies: ForumCollectorDependencies = {}
): Promise<ForumCollectorResult> {
  const fetchText = dependencies.fetchText ?? safeDiscoveryFetchText;
  const siteDomain = normalizeDomain(input.siteDomain);
  const maxPages = bounded(input.maxPages, 10, 1, 25);
  const maxDepth = bounded(input.maxDepth, 1, 0, 2);
  const timeoutMs = bounded(input.timeoutMs, 8_000, 1_000, 30_000);
  const deadlineAt = Date.now() + COLLECTOR_TOTAL_DEADLINE_MS;
  const seeds = [...new Set(input.seedUrls.map(normalizeForumUrl))]
    .filter((url) => normalizeDomain(new URL(url).hostname) === siteDomain)
    .slice(0, 10);
  if (!siteDomain || !seeds.length) throw new Error("crowd_collector_seed_domain_mismatch");

  const skipped: Record<string, number> = {};
  const bump = (reason: string) => { skipped[reason] = (skipped[reason] ?? 0) + 1; };
  const robotsByOrigin = new Map<string, string>();
  const queue = seeds.map((url) => ({ url, depth: 0 }));
  const enqueued = new Set(queue.map((item) => item.url));
  const visited = new Set<string>();
  const pages: CollectedPage[] = [];
  const termsUrls = new Set<string>();
  let pagesRequested = 0;

  while (queue.length && pagesRequested < maxPages) {
    const robotsTimeoutMs = remainingTimeout(deadlineAt, timeoutMs);
    if (!robotsTimeoutMs) {
      bump("collector_deadline_exceeded");
      break;
    }
    const next = queue.shift()!;
    if (visited.has(next.url)) continue;
    visited.add(next.url);
    if (normalizeDomain(new URL(next.url).hostname) !== siteDomain) {
      bump("cross_domain_url");
      continue;
    }

    const origin = new URL(next.url).origin;
    let robots = robotsByOrigin.get(origin);
    if (robots === undefined) {
      const robotsResult = await fetchRobots(fetchText, origin, siteDomain, robotsTimeoutMs);
      if (!robotsResult.ok) {
        bump(robotsResult.reason);
        continue;
      }
      robots = robotsResult.text;
      robotsByOrigin.set(origin, robots);
    }
    if (robotsTxtDisallows(robots, next.url, COLLECTOR_USER_AGENT)) {
      bump("robots_disallowed");
      continue;
    }

    pagesRequested += 1;
    const pageTimeoutMs = remainingTimeout(deadlineAt, timeoutMs);
    if (!pageTimeoutMs) {
      bump("collector_deadline_exceeded");
      break;
    }
    let response: SafeDiscoveryHttpResponse;
    try {
      response = await fetchText({
        url: next.url,
        timeoutMs: pageTimeoutMs,
        maxBytes: 800_000,
        maxRedirects: 3,
        headers: { "user-agent": COLLECTOR_USER_AGENT },
        redirectAllowed: (url) => normalizeDomain(url.hostname) === siteDomain
      });
    } catch (error) {
      bump(safeErrorCode(error, "page_fetch_failed"));
      continue;
    }
    const finalUrl = normalizeForumUrl(response.url);
    if (normalizeDomain(new URL(finalUrl).hostname) !== siteDomain) {
      bump("cross_domain_redirect");
      continue;
    }
    if (response.status < 200 || response.status >= 300) {
      bump(`page_http_${response.status}`);
      continue;
    }
    const contentType = headerValue(response, "content-type").toLowerCase();
    if (contentType && !contentType.includes("text/html") && !contentType.includes("application/xhtml")) {
      bump("page_not_html");
      continue;
    }

    const page = analyzeForumHtml(finalUrl, response.body);
    pages.push(page);
    for (const link of page.links) {
      if (TERMS_LINK_PATTERN.test(`${link} ${anchorLabelForHref(response.body, link)}`)) termsUrls.add(link);
      const parsedLink = new URL(link);
      if (next.depth >= maxDepth || !FORUM_LINK_PATTERN.test(`${parsedLink.pathname}${parsedLink.search}`) || enqueued.has(link)) continue;
      if (normalizeDomain(parsedLink.hostname) !== siteDomain) continue;
      enqueued.add(link);
      queue.push({ url: link, depth: next.depth + 1 });
    }
  }

  const terms = await readTermsPolicy({
    urls: [...termsUrls].sort(),
    siteDomain,
    robotsByOrigin,
    timeoutMs,
    deadlineAt,
    fetchText,
    bump
  });
  const targetTokens = targetContextTokens(input);
  const scoredPages = pages
    .filter((page): page is CollectedPage & { contextType: "thread" | "category" } => Boolean(page.contextType))
    .map((page) => ({ page, score: relevanceScore(targetTokens, `${page.title ?? ""} ${page.text}`) }));
  const relevantThreadFound = scoredPages.some(({ page, score }) => (
    page.contextType === "thread" && score >= 0.65 && page.replyAvailable && !page.isLocked
  ));

  const candidates = scoredPages.map(({ page, score }): ForumCollectorCandidate => {
    const action = page.contextType === "thread"
      ? CrowdOpportunityAction.reply_existing
      : CrowdOpportunityAction.create_topic;
    const formAvailable = page.contextType === "thread" ? page.replyAvailable : page.topicAvailable;
    const riskFlags = [
      ...(!terms.observed ? ["terms_policy_unobserved"] : []),
      ...(page.captchaDetected ? ["captcha_detected"] : []),
      ...(!SUPPORTED_ENGINES.has(page.engine) ? ["unsupported_engine"] : [])
    ];
    return {
      canonicalUrl: page.url,
      contextType: page.contextType,
      engine: page.engine,
      engineSupported: SUPPORTED_ENGINES.has(page.engine),
      recommendedAction: action,
      formAvailable,
      isLocked: page.isLocked,
      captchaDetected: page.captchaDetected,
      relevantThreadFound,
      title: page.title,
      contextExcerpt: page.text.slice(0, 20_000),
      language: page.language,
      activityAt: page.activityAt,
      moderationState: page.moderationState,
      relevanceScore: score,
      confidence: page.engine === "unknown" ? 0.45 : page.contextType && formAvailable ? 0.85 : 0.6,
      termsPolicyHash: terms.hash,
      termsPolicyObserved: terms.observed,
      analyzerVersion: "forum-readonly-collector-v1",
      evidence: {
        collectorMode: "read_only",
        pageUrl: page.url,
        pageContentHash: stableHash(page.text),
        pageSignals: {
          contextType: page.contextType,
          replyAvailable: page.replyAvailable,
          topicAvailable: page.topicAvailable,
          isLocked: page.isLocked,
          captchaDetected: page.captchaDetected
        },
        publicationCapability: {
          replyAvailable: page.replyAvailable,
          topicAvailable: page.topicAvailable,
          writableFormObserved: formAvailable
        },
        firstPost: page.posts[0] ?? null,
        lastPost: page.posts.at(-1) ?? null,
        targetUrlAlreadyPresent: targetUrlInText(page.text, input.targetUrl),
        termsPolicy: {
          observed: terms.observed,
          url: terms.url,
          hash: terms.hash
        }
      },
      riskFlags
    };
  });

  return {
    candidates,
    summary: {
      mode: "read_only",
      pagesRequested,
      pagesAnalyzed: pages.length,
      candidatePages: candidates.length,
      skipped,
      termsPolicyObserved: terms.observed,
      ...(terms.url ? { termsPolicyUrl: terms.url } : {}),
      limits: { maxPages, maxDepth, timeoutMs, totalDeadlineMs: COLLECTOR_TOTAL_DEADLINE_MS }
    }
  };
}

export function analyzeForumHtml(url: string, html: string): CollectedPage {
  const title = decodeHtml(firstMatch(html, /<title[^>]*>([\s\S]*?)<\/title>/iu))?.replace(/\s+/gu, " ").trim();
  const text = htmlToText(html).slice(0, 100_000);
  const lower = `${url}\n${html.slice(0, 200_000)}`.toLowerCase();
  const engine = detectForumEngine(lower);
  const contextType = detectContextType(url, lower);
  const replyAvailable = /(?:name=["']?(?:message|post|reply)|<textarea|reply[-_ ]?(?:button|form)|ответить|написать ответ)/iu.test(html);
  const topicAvailable = /(?:new[-_ ]?(?:topic|thread)|post(?:ing)?\.php\?mode=post|create[-_ ]?topic|создать тему|новая тема)/iu.test(html);
  const isLocked = /(?:thread[-_ ]?locked|topic[-_ ]?locked|discussion[-_ ]?closed|тема закрыта|обсуждение закрыто|locked-icon)/iu.test(lower);
  const captchaDetected = /(?:g-recaptcha|h-captcha|hcaptcha|turnstile|cf-turnstile|captcha)/iu.test(html);
  const activityAt = latestDateTime(html);
  const language = detectLanguage(text);
  const moderationState = isLocked ? "closed" : /(?:awaiting moderation|pending approval|премодерац)/iu.test(text) ? "moderated" : undefined;
  const links = extractLinks(url, html);
  const posts = extractForumPosts(html);
  return {
    url,
    title,
    text,
    engine,
    contextType,
    replyAvailable,
    topicAvailable,
    isLocked,
    captchaDetected,
    moderationState,
    language,
    activityAt,
    links,
    posts
  };
}

function detectForumEngine(lower: string) {
  if (/(?:discourse|data-discourse-setup|\/latest\.json)/u.test(lower)) return "discourse";
  if (/(?:phpbb|viewtopic\.php|viewforum\.php)/u.test(lower)) return "phpbb";
  if (/(?:xenforo|xf-init|data-xf-click)/u.test(lower)) return "xenforo";
  if (/(?:vbulletin|showthread\.php)/u.test(lower)) return "vbulletin";
  if (/(?:mybb|mybb\.com|newreply\.php)/u.test(lower)) return "mybb";
  if (/(?:simple machines forum|smf|index\.php\?topic=)/u.test(lower)) return "smf";
  if (/(?:wp-content|bbpress|buddypress)/u.test(lower)) return "wordpress";
  return "unknown";
}

function detectContextType(url: string, lower: string): "thread" | "category" | undefined {
  const path = new URL(url).pathname.toLowerCase();
  if (/(?:viewtopic\.php|showthread\.php|\/t\/|\/thread|\/topic|[?&]topic=)/u.test(`${url.toLowerCase()} ${path}`)) return "thread";
  if (/(?:viewforum\.php|\/c\/|\/categor|\/forum|\/board)/u.test(`${url.toLowerCase()} ${path}`)) return "category";
  if (/(?:topic-title|thread-title|discussion-title|data-topic-id)/u.test(lower)) return "thread";
  if (/(?:forum-title|category-title|topic-list|thread-list)/u.test(lower)) return "category";
  return undefined;
}

function extractLinks(baseUrl: string, html: string) {
  const links = new Set<string>();
  for (const match of html.matchAll(/<a\b[^>]*\bhref\s*=\s*(["'])(.*?)\1/giu)) {
    try {
      const url = normalizeForumUrl(new URL(decodeHtml(match[2]) ?? "", baseUrl).toString());
      if (["http:", "https:"].includes(new URL(url).protocol)) links.add(url);
    } catch {
      // Invalid/non-HTTP links are ignored and never fetched.
    }
  }
  return [...links].sort();
}

function anchorLabelForHref(html: string, absoluteHref: string) {
  const pathname = new URL(absoluteHref).pathname;
  const escaped = pathname.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return decodeHtml(firstMatch(html, new RegExp(`<a\\b[^>]*href=["'][^"']*${escaped}[^"']*["'][^>]*>([\\s\\S]*?)<\\/a>`, "iu"))) ?? "";
}

async function fetchRobots(
  fetchText: typeof safeDiscoveryFetchText,
  origin: string,
  siteDomain: string,
  timeoutMs: number
) {
  try {
    const response = await fetchText({
      url: new URL("/robots.txt", origin).toString(),
      timeoutMs,
      maxBytes: 100_000,
      maxRedirects: 2,
      headers: { "user-agent": COLLECTOR_USER_AGENT },
      redirectAllowed: (url) => normalizeDomain(url.hostname) === siteDomain
    });
    if (normalizeDomain(new URL(response.url).hostname) !== siteDomain) {
      return { ok: false as const, reason: "robots_cross_domain_redirect" };
    }
    if (response.status === 404) return { ok: true as const, text: "" };
    if (response.status < 200 || response.status >= 300) return { ok: false as const, reason: `robots_http_${response.status}` };
    return { ok: true as const, text: response.body };
  } catch (error) {
    return { ok: false as const, reason: safeErrorCode(error, "robots_unavailable") };
  }
}

async function readTermsPolicy(input: {
  urls: string[];
  siteDomain: string;
  robotsByOrigin: Map<string, string>;
  timeoutMs: number;
  deadlineAt: number;
  fetchText: typeof safeDiscoveryFetchText;
  bump: (reason: string) => void;
}) {
  for (const url of input.urls.slice(0, 3)) {
    const robotsTimeoutMs = remainingTimeout(input.deadlineAt, input.timeoutMs);
    if (!robotsTimeoutMs) {
      input.bump("collector_deadline_exceeded");
      break;
    }
    if (normalizeDomain(new URL(url).hostname) !== input.siteDomain) continue;
    const origin = new URL(url).origin;
    let robots = input.robotsByOrigin.get(origin);
    if (robots === undefined) {
      const robotsResult = await fetchRobots(input.fetchText, origin, input.siteDomain, robotsTimeoutMs);
      if (!robotsResult.ok) {
        input.bump(`terms_${robotsResult.reason}`);
        continue;
      }
      robots = robotsResult.text;
      input.robotsByOrigin.set(origin, robots);
    }
    if (robotsTxtDisallows(robots, url, COLLECTOR_USER_AGENT)) {
      input.bump("terms_robots_disallowed");
      continue;
    }
    try {
      const termsTimeoutMs = remainingTimeout(input.deadlineAt, input.timeoutMs);
      if (!termsTimeoutMs) {
        input.bump("collector_deadline_exceeded");
        break;
      }
      const response = await input.fetchText({
        url,
        timeoutMs: termsTimeoutMs,
        maxBytes: 300_000,
        maxRedirects: 2,
        headers: { "user-agent": COLLECTOR_USER_AGENT },
        redirectAllowed: (redirectUrl) => normalizeDomain(redirectUrl.hostname) === input.siteDomain
      });
      if (response.status < 200 || response.status >= 300) {
        input.bump(`terms_http_${response.status}`);
        continue;
      }
      const finalUrl = normalizeForumUrl(response.url);
      if (normalizeDomain(new URL(finalUrl).hostname) !== input.siteDomain) {
        input.bump("terms_cross_domain_redirect");
        continue;
      }
      const text = htmlToText(response.body).slice(0, 100_000);
      if (text.length < 100) {
        input.bump("terms_content_too_short");
        continue;
      }
      return { observed: true, url: finalUrl, hash: stableHash({ url: finalUrl, text }) };
    } catch (error) {
      input.bump(safeErrorCode(error, "terms_fetch_failed"));
    }
  }
  return { observed: false, hash: stableHash({ siteDomain: input.siteDomain, state: "terms_policy_unobserved" }) };
}

function targetContextTokens(input: ForumCollectorInput) {
  let targetPath = "";
  try { targetPath = new URL(input.targetUrl).pathname; } catch { /* validated by project intake */ }
  const editorialContext = `${input.targetAnchor ?? ""} ${input.targetDescription ?? ""}`.trim();
  return tokenize(editorialContext || targetPath);
}

function relevanceScore(targetTokens: string[], pageText: string) {
  if (!targetTokens.length) return 0;
  const pageTokens = new Set(tokenize(pageText));
  const matched = targetTokens.filter((token) => pageTokens.has(token)).length;
  return Math.round(Math.min(1, matched / targetTokens.length) * 1000) / 1000;
}

function tokenize(value: string) {
  const stop = new Set(["https", "http", "www", "com", "для", "это", "как", "или", "the", "and", "with", "from"]);
  return [...new Set((value.toLowerCase().match(/[a-zа-яё0-9]{3,}/giu) ?? [])
    .filter((token) => !stop.has(token))
    .map(normalizeToken))].slice(0, 40);
}

function normalizeToken(token: string) {
  if (/[а-яё]/iu.test(token) && token.length > 5) {
    return token.replace(/(?:иями|ями|ами|ого|ему|ому|иях|ах|ях|ией|ей|ов|ев|ок|ия|ию|ии|ый|ий|ой|ая|яя|ое|ее|ые|ие|ом|ем|ам|ям|ы|и|а|я|у|ю|е|о)$/iu, "");
  }
  if (/^[a-z]+$/u.test(token) && token.length > 5) return token.replace(/(?:ing|ed|es|s)$/u, "");
  return token;
}

function htmlToText(html: string) {
  return decodeHtml(html
    .replace(/<script\b[\s\S]*?<\/script>/giu, " ")
    .replace(/<style\b[\s\S]*?<\/style>/giu, " ")
    .replace(/<noscript\b[\s\S]*?<\/noscript>/giu, " ")
    .replace(/<[^>]+>/gu, " "))
    ?.replace(/\s+/gu, " ")
    .trim() ?? "";
}

function extractForumPosts(html: string) {
  const blocks = [
    ...html.matchAll(/<article\b[^>]*>([\s\S]*?)<\/article>/giu),
    ...html.matchAll(/<(?:div|section)\b[^>]*(?:class|data-testid)=["'][^"']*(?:post-body|post-content|message-body|topic-post|cooked)[^"']*["'][^>]*>([\s\S]*?)<\/(?:div|section)>/giu)
  ];
  const seen = new Set<string>();
  const posts = [];
  for (const block of blocks) {
    const text = htmlToText(block[1] ?? "").slice(0, 5_000);
    if (text.length < 20) continue;
    const contentHash = stableHash(text);
    if (seen.has(contentHash)) continue;
    seen.add(contentHash);
    posts.push({ excerpt: text.slice(0, 1_000), contentHash });
  }
  return posts.slice(0, 100);
}

function targetUrlInText(text: string, targetUrl: string) {
  const normalizedTarget = normalizeComparableUrl(targetUrl);
  if (!normalizedTarget) return false;
  return (text.match(/https?:\/\/[^\s<>"'\])}]+/giu) ?? [])
    .some((value) => normalizeComparableUrl(value.replace(/[.,;:!?]+$/u, "")) === normalizedTarget);
}

function normalizeComparableUrl(value: string) {
  try {
    return normalizeForumUrl(value).replace(/\/$/u, "");
  } catch {
    return "";
  }
}

function decodeHtml(value?: string) {
  return value?.replace(/&nbsp;/giu, " ")
    .replace(/&amp;/giu, "&")
    .replace(/&quot;/giu, "\"")
    .replace(/&#39;|&apos;/giu, "'")
    .replace(/&lt;/giu, "<")
    .replace(/&gt;/giu, ">");
}

function latestDateTime(html: string) {
  const values = [...html.matchAll(/<time\b[^>]*\bdatetime=["']([^"']+)["']/giu)]
    .map((match) => new Date(match[1]))
    .filter((date) => Number.isFinite(date.getTime()))
    .sort((left, right) => right.getTime() - left.getTime());
  return values[0]?.toISOString();
}

function detectLanguage(text: string) {
  const letters = text.match(/[a-zа-яё]/giu) ?? [];
  if (letters.length < 20) return undefined;
  const cyrillic = letters.filter((letter) => /[а-яё]/iu.test(letter)).length;
  return cyrillic / letters.length >= 0.6 ? "ru" : "en";
}

function headerValue(response: SafeDiscoveryHttpResponse, name: string) {
  const value = response.headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] ?? "" : value ?? "";
}

function firstMatch(value: string, pattern: RegExp) {
  return pattern.exec(value)?.[1];
}

function safeErrorCode(error: unknown, fallback: string) {
  const value = error instanceof Error ? error.message : fallback;
  return /^[a-z0-9_]{1,80}$/u.test(value) ? value : fallback;
}

function bounded(value: number | undefined, fallback: number, min: number, max: number) {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(value as number)));
}

function remainingTimeout(deadlineAt: number, configuredTimeoutMs: number) {
  const remainingMs = deadlineAt - Date.now();
  if (remainingMs < 1_000) return 0;
  return Math.min(configuredTimeoutMs, remainingMs);
}
