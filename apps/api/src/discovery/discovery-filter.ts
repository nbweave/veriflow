import { isIP } from "node:net";
import { normalizeDomain } from "@veriflow/shared";
import { detectCanonicalEngine } from "../sites/engine-adapter-registry";
import { isPublicDiscoveryIpAddress } from "./safe-discovery-http";

export type DiscoveryCandidateTerminalStatus = "technical_rejected" | "index_rejected" | "technical_passed" | "manual_review";

export interface NormalizedDiscoveryUrl {
  url: string;
  domain: string;
}

export interface DiscoveryIndexabilitySignals {
  noindexMeta: boolean;
  xRobotsNoindex: boolean;
  canonicalUrl?: string;
  canonicalDifferentDomain: boolean;
  robotsBlocked: boolean;
}

export interface DiscoveryTechnicalSignals {
  contentType?: string;
  htmlBytes: number;
  engine: string;
  title?: string;
  registrationSignal: boolean;
  replySignal: boolean;
  commentSignal: boolean;
  profileSignal: boolean;
  closedSignal: boolean;
  captchaSignal: boolean;
  botChallengeSignal: boolean;
}

export interface DiscoveryAssessment {
  status: DiscoveryCandidateTerminalStatus;
  stage: string;
  engine: string;
  title?: string;
  rejectionReason?: string;
  technicalSignals: DiscoveryTechnicalSignals;
  indexability: DiscoveryIndexabilitySignals;
}

export interface AssessDiscoveryCandidateInput {
  url: string;
  html: string;
  contentType?: string | null;
  xRobotsTag?: string | null;
  robotsBlocked?: boolean;
}

const TRACKING_PARAMS = new Set([
  "fbclid",
  "gclid",
  "gbraid",
  "wbraid",
  "yclid",
  "mc_cid",
  "mc_eid",
  "igshid",
  "ref",
  "ref_src"
]);

const EN_MARKERS = ["forum", "discussion", "thread", "comments", "leave a comment", "reply", "profile"];
const RU_MARKERS = ["форум", "обсуждение", "тема", "комментарии", "оставить комментарий", "ответить", "профиль"];

export function normalizeDiscoveryUrl(input: string): NormalizedDiscoveryUrl {
  const url = new URL(input.trim());
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("URL must include http:// or https:// protocol");
  }
  if (url.username || url.password) throw new Error("Discovery URL must not include userinfo");
  assertPublicDiscoveryHost(url.hostname);

  url.hash = "";
  url.hostname = url.hostname.toLowerCase();
  if ((url.protocol === "http:" && url.port === "80") || (url.protocol === "https:" && url.port === "443")) {
    url.port = "";
  }

  const params = Array.from(url.searchParams.entries())
    .filter(([key]) => !key.toLowerCase().startsWith("utm_") && !TRACKING_PARAMS.has(key.toLowerCase()))
    .sort(([left], [right]) => left.localeCompare(right));
  url.search = "";
  for (const [key, value] of params) url.searchParams.append(key, value);

  return {
    url: url.toString(),
    domain: normalizeDomain(url.toString())
  };
}

export function assertPublicDiscoveryHost(hostname: string): void {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!host) throw new Error("Discovery URL host is required");
  if (host === "localhost" || host.endsWith(".localhost") || host === "local" || host.endsWith(".local")) {
    throw new Error("Discovery URL host must be public");
  }
  if (host === "metadata.google.internal") throw new Error("Discovery URL host must be public");

  const ipKind = isIP(host);
  if (ipKind && !isPublicDiscoveryIpAddress(host)) throw new Error("Discovery URL host must be public");
}

export function parseDiscoveryUrlList(input: { manualUrls?: string[]; manualText?: string }): string[] {
  const rawValues = [...(input.manualUrls ?? []), ...(input.manualText ?? "").split(/[\s,;]+/)]
    .map((value) => value.trim())
    .filter(Boolean);
  return Array.from(new Set(rawValues));
}

export function buildDiscoverySearchQueries(topics: string[], language = "en"): string[] {
  const markers = language.toLowerCase().startsWith("ru") ? [...RU_MARKERS, ...EN_MARKERS] : [...EN_MARKERS, ...RU_MARKERS];
  const queries = topics.flatMap((topic) => markers.map((marker) => `${topic.trim()} ${marker}`));
  return Array.from(new Set(queries.filter((query) => query.trim().length > 0)));
}

export function assessDiscoveryCandidate(input: AssessDiscoveryCandidateInput): DiscoveryAssessment {
  const html = input.html;
  const lowerHtml = html.toLowerCase();
  const title = extractTitle(html);
  const engine = detectEngine(input.url, html);
  const indexability = detectIndexability(input.url, html, input.xRobotsTag, Boolean(input.robotsBlocked));
  const registrationSignal = hasRegistrationSignal(lowerHtml);
  const replySignal = hasReplySignal(lowerHtml);
  const commentSignal = hasCommentSignal(lowerHtml);
  const profileSignal = hasProfileSignal(lowerHtml);
  const closedSignal = hasClosedSignal(lowerHtml);
  const captchaSignal = hasCaptchaSignal(lowerHtml);
  const botChallengeSignal = hasBotChallengeSignal(lowerHtml);
  const technicalSignals: DiscoveryTechnicalSignals = {
    contentType: input.contentType ?? undefined,
    htmlBytes: Buffer.byteLength(html, "utf8"),
    engine,
    title,
    registrationSignal,
    replySignal,
    commentSignal,
    profileSignal,
    closedSignal,
    captchaSignal,
    botChallengeSignal
  };

  if (captchaSignal || botChallengeSignal) {
    return reject("manual_review", "technical_filter", "captcha_or_antibot", engine, title, technicalSignals, indexability);
  }
  if (closedSignal) {
    return reject("technical_rejected", "technical_filter", "closed_or_archived", engine, title, technicalSignals, indexability);
  }
  if (indexability.noindexMeta || indexability.xRobotsNoindex || indexability.canonicalDifferentDomain || indexability.robotsBlocked) {
    return reject("index_rejected", "indexability_filter", "not_indexable", engine, title, technicalSignals, indexability);
  }
  if (technicalSignals.htmlBytes < 300) {
    return reject("technical_rejected", "technical_filter", "technical_unavailable", engine, title, technicalSignals, indexability);
  }

  const hasPublicationPath = registrationSignal || replySignal || commentSignal || profileSignal;
  if (!hasPublicationPath) {
    return reject("technical_rejected", "technical_filter", "no_registration_or_reply_form", engine, title, technicalSignals, indexability);
  }
  if (engine === "unknown") {
    return reject("manual_review", "technical_filter", "unsupported_engine", engine, title, technicalSignals, indexability);
  }

  return {
    status: "technical_passed",
    stage: "mvp1_filter",
    engine,
    title,
    technicalSignals,
    indexability
  };
}

export function robotsTxtDisallows(robotsText: string, targetUrl: string, userAgent = "VeriFlowCrawler"): boolean {
  const target = new URL(targetUrl);
  const lines = robotsText.split(/\r?\n/).map((line) => line.replace(/#.*/, "").trim());
  const groups: Array<{ agents: string[]; rules: Array<{ allow: boolean; pattern: string }> }> = [];
  let group: { agents: string[]; rules: Array<{ allow: boolean; pattern: string }> } | null = null;

  for (const line of lines) {
    if (!line) continue;
    const separator = line.indexOf(":");
    if (separator === -1) continue;
    const key = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();

    if (key === "user-agent") {
      if (!group || group.rules.length > 0) {
        group = { agents: [], rules: [] };
        groups.push(group);
      }
      if (value) group.agents.push(value.toLowerCase());
      continue;
    }

    if ((key === "allow" || key === "disallow") && group) {
      if (key === "allow" || value) group.rules.push({ allow: key === "allow", pattern: value });
    }
  }

  const normalizedAgent = userAgent.toLowerCase();
  const ranked = groups
    .map((candidate) => ({
      group: candidate,
      rank: Math.max(-1, ...candidate.agents.map((agent) => agent === "*" ? 0 : normalizedAgent.includes(agent) ? agent.length : -1))
    }))
    .filter((candidate) => candidate.rank >= 0);
  if (!ranked.length) return false;
  const bestRank = Math.max(...ranked.map((candidate) => candidate.rank));
  const path = `${target.pathname}${target.search}`;
  const matches = ranked
    .filter((candidate) => candidate.rank === bestRank)
    .flatMap((candidate) => candidate.group.rules)
    .filter((rule) => rule.pattern && robotsPatternMatches(rule.pattern, path))
    .sort((left, right) => {
      const specificity = robotsPatternSpecificity(right.pattern) - robotsPatternSpecificity(left.pattern);
      return specificity || Number(right.allow) - Number(left.allow);
    });
  return matches[0] ? !matches[0].allow : false;
}

function robotsPatternMatches(pattern: string, path: string): boolean {
  const anchoredAtEnd = pattern.endsWith("$");
  const source = (anchoredAtEnd ? pattern.slice(0, -1) : pattern)
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${source}${anchoredAtEnd ? "$" : ""}`).test(path);
}

function robotsPatternSpecificity(pattern: string): number {
  return pattern.replace(/[*$]/g, "").length;
}

function reject(
  status: DiscoveryCandidateTerminalStatus,
  stage: string,
  rejectionReason: string,
  engine: string,
  title: string | undefined,
  technicalSignals: DiscoveryTechnicalSignals,
  indexability: DiscoveryIndexabilitySignals
): DiscoveryAssessment {
  return {
    status,
    stage,
    engine,
    title,
    rejectionReason,
    technicalSignals,
    indexability
  };
}

function detectEngine(url: string, html: string): string {
  const lowerHtml = html.toLowerCase();
  return detectCanonicalEngine(url, html, {
    hasGenericInteraction: hasCommentSignal(lowerHtml) || hasReplySignal(lowerHtml)
  });
}

function detectIndexability(url: string, html: string, xRobotsTag?: string | null, robotsBlocked = false): DiscoveryIndexabilitySignals {
  const lowerHtml = html.toLowerCase();
  const canonicalUrl = extractCanonical(url, html);
  const canonicalDifferentDomain = Boolean(canonicalUrl && normalizeDomain(canonicalUrl) !== normalizeDomain(url));
  return {
    noindexMeta: /<meta[^>]+name=["']robots["'][^>]+content=["'][^"']*noindex/i.test(html) || /<meta[^>]+content=["'][^"']*noindex[^"']*["'][^>]+name=["']robots["']/i.test(html),
    xRobotsNoindex: Boolean(xRobotsTag?.toLowerCase().includes("noindex")),
    canonicalUrl,
    canonicalDifferentDomain,
    robotsBlocked: robotsBlocked || lowerHtml.includes("data-veriflow-robots-blocked")
  };
}

function extractTitle(html: string): string | undefined {
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return match?.[1]?.replace(/\s+/g, " ").trim().slice(0, 180) || undefined;
}

function extractCanonical(baseUrl: string, html: string): string | undefined {
  const match = html.match(/<link[^>]+rel=["'][^"']*canonical[^"']*["'][^>]*>/i);
  const tag = match?.[0];
  const href = tag?.match(/href=["']([^"']+)["']/i)?.[1];
  if (!href) return undefined;
  try {
    return new URL(href, baseUrl).toString();
  } catch {
    return undefined;
  }
}

function hasRegistrationSignal(lowerHtml: string): boolean {
  return /register|sign up|signup|create account|join now|создать аккаунт|регистрац|зарегистр/.test(lowerHtml);
}

function hasReplySignal(lowerHtml: string): boolean {
  return /post a reply|reply to thread|reply|ответить|написать ответ/.test(lowerHtml);
}

function hasCommentSignal(lowerHtml: string): boolean {
  return /commentform|leave a comment|post comment|add comment|textarea[^>]+comment|комментари/.test(lowerHtml);
}

function hasProfileSignal(lowerHtml: string): boolean {
  return /profile|website|homepage|signature|about me|профил|сайт<\/label>|подпись/.test(lowerHtml);
}

function hasClosedSignal(lowerHtml: string): boolean {
  return /thread closed|topic closed|comments are closed|locked|archived|тема закрыта|комментарии закрыты|архив/.test(lowerHtml);
}

function hasCaptchaSignal(lowerHtml: string): boolean {
  return /captcha|g-recaptcha|hcaptcha|cf-turnstile|recaptcha/.test(lowerHtml);
}

function hasBotChallengeSignal(lowerHtml: string): boolean {
  return /cloudflare|checking your browser|bot challenge|access denied|ddos-guard|verify you are human/.test(lowerHtml);
}
