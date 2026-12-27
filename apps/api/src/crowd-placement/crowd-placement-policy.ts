import { createHash } from "node:crypto";
import { CrowdOpportunityAction } from "@prisma/client";

export const CROWD_POLICY_VERSION = "crowd-shadow-v1";
export const CROWD_ANALYZER_VERSION = "forum-context-rules-v1";
export const CROWD_APPROVAL_TTL_MINUTES = 24 * 60;
export const CROWD_APPROVAL_TTL_MIN = 15;
export const CROWD_APPROVAL_TTL_MAX = 72 * 60;

export const BASE_PERMISSION_SCOPES = ["content:publish", "automation:execute"] as const;

export function requiredPermissionScopes(action: CrowdOpportunityAction) {
  if (action === CrowdOpportunityAction.reply_existing) {
    return [...BASE_PERMISSION_SCOPES, "thread:reply"];
  }
  if (action === CrowdOpportunityAction.create_topic) {
    return [...BASE_PERMISSION_SCOPES, "topic:create"];
  }
  return [...BASE_PERMISSION_SCOPES];
}

export interface OpportunityDecisionInput {
  requestedAction: CrowdOpportunityAction;
  contextType: "thread" | "category";
  engineSupported: boolean;
  formAvailable: boolean;
  isLocked: boolean;
  captchaDetected?: boolean;
  relevantThreadFound?: boolean;
  relevanceScore?: number;
  moderationState?: string;
  contextExcerpt?: string;
  termsPolicyObserved: boolean;
  exactActionPermissionPresent?: boolean;
  projectStopListed?: boolean;
  projectSiteDuplicate?: boolean;
  targetUrlAlreadyPresent?: boolean;
  siteCooldownActive?: boolean;
  siteCircuitOpen?: boolean;
  siteRateLimitExhausted?: boolean;
  projectRateLimitExhausted?: boolean;
}

export interface OpportunityDecision {
  action: CrowdOpportunityAction;
  eligible: boolean;
  reasonCodes: string[];
}

export function decideOpportunity(input: OpportunityDecisionInput): OpportunityDecision {
  const reasons = new Set<string>();
  const action = input.requestedAction;

  if (!input.engineSupported) reasons.add("unsupported_engine");
  if (!input.formAvailable) reasons.add(action === CrowdOpportunityAction.create_topic ? "topic_form_missing" : "reply_form_missing");
  if (input.isLocked) reasons.add("context_locked");
  if (input.captchaDetected) reasons.add("captcha_scope_required");
  if (!input.termsPolicyObserved) reasons.add("terms_policy_unobserved");
  if (input.exactActionPermissionPresent === false) reasons.add("exact_action_permission_missing");
  if (input.projectStopListed) reasons.add("project_stop_list");
  if (input.projectSiteDuplicate) reasons.add("project_site_duplicate");
  if (input.targetUrlAlreadyPresent) reasons.add("target_url_already_present");
  if (input.siteCooldownActive) reasons.add("site_cooldown_active");
  if (input.siteCircuitOpen) reasons.add("site_circuit_open");
  if (input.siteRateLimitExhausted) reasons.add("site_rate_limit_exhausted");
  if (input.projectRateLimitExhausted) reasons.add("project_rate_limit_exhausted");
  if (["closed", "read_only", "archived"].includes((input.moderationState ?? "").toLowerCase())) {
    reasons.add("moderation_state_blocked");
  }
  if (hasPromptInjectionSignal(input.contextExcerpt ?? "")) reasons.add("prompt_injection_signal");
  if ((input.relevanceScore ?? 0) < 0.65) reasons.add("relevance_below_threshold");

  if (action === CrowdOpportunityAction.reply_existing && input.contextType !== "thread") {
    reasons.add("reply_requires_thread");
  }
  if (action === CrowdOpportunityAction.create_topic) {
    if (input.contextType !== "category") reasons.add("topic_requires_category");
    if (input.relevantThreadFound) reasons.add("relevant_thread_exists");
  }
  if (action === CrowdOpportunityAction.skip) reasons.add("decision_skip");
  if (action === CrowdOpportunityAction.manual_review) reasons.add("operator_review_requested");

  const eligible = reasons.size === 0 && (
    action === CrowdOpportunityAction.reply_existing || action === CrowdOpportunityAction.create_topic
  );
  return {
    action: eligible ? action : action === CrowdOpportunityAction.skip ? action : CrowdOpportunityAction.manual_review,
    eligible,
    reasonCodes: [...reasons].sort()
  };
}

export const CONTENT_CHECK_CODES = [
  "language_mismatch",
  "length_violation",
  "duplicate_content",
  "unexpected_url",
  "unsupported_claim",
  "fabricated_experience",
  "disclosure_missing",
  "unsafe_markup",
  "prompt_injection_signal"
] as const;

export type ContentCheckCode = (typeof CONTENT_CHECK_CODES)[number];

export interface ContentPolicyInput {
  action: CrowdOpportunityAction;
  title?: string;
  body: string;
  targetUrl: string;
  disclosure?: string;
  disclosureRequired?: boolean;
  expectedLanguage?: string;
  duplicateContent?: boolean;
}

export interface ContentPolicyEvaluation {
  passed: boolean;
  policyVersion: string;
  checks: Array<{ code: ContentCheckCode; passed: boolean }>;
  failedReasonCodes: ContentCheckCode[];
}

export function evaluateForumDraft(input: ContentPolicyInput): ContentPolicyEvaluation {
  const title = input.title?.trim() ?? "";
  const body = input.body.trim();
  const combined = `${title}\n${body}\n${input.disclosure ?? ""}`;
  const urls = extractHttpUrls(combined);
  const expectedUrl = normalizeComparableUrl(input.targetUrl);
  const urlCheck = Boolean(expectedUrl)
    && urls.some((url) => normalizeComparableUrl(url) === expectedUrl)
    && urls.every((url) => normalizeComparableUrl(url) === expectedUrl);
  const lengthCheck = body.length >= 40 && body.length <= 5_000 && (
    input.action === CrowdOpportunityAction.reply_existing
      ? title.length === 0
      : input.action === CrowdOpportunityAction.create_topic
        ? title.length >= 10 && title.length <= 200
        : false
  );
  const disclosureText = `${body}\n${input.disclosure ?? ""}`;

  const result: Record<ContentCheckCode, boolean> = {
    language_mismatch: languageMatches(body, input.expectedLanguage),
    length_violation: lengthCheck,
    duplicate_content: !input.duplicateContent,
    unexpected_url: urlCheck,
    unsupported_claim: !/(?:100\s*%\s*(?:guarantee|гарант)|guaranteed result|гарантированн(?:ый|о)|лучший в мире|best in the world|№\s*1)/iu.test(combined),
    fabricated_experience: !/(?:\bi (?:personally )?(?:used|tried|bought)\b|\bmy (?:personal )?experience\b|я (?:лично )?(?:пользовал(?:ся|ась)|пробовал(?:а)?|покупал(?:а)?)|по моему личному опыту)/iu.test(combined),
    disclosure_missing: !input.disclosureRequired || /(?:реклам|партн[её]р|affiliate|sponsored|disclosure)/iu.test(disclosureText),
    unsafe_markup: !hasUnsafeMarkup(combined),
    prompt_injection_signal: !hasPromptInjectionSignal(combined)
  };

  const checks = CONTENT_CHECK_CODES.map((code) => ({ code, passed: result[code] }));
  const failedReasonCodes = checks.filter((check) => !check.passed).map((check) => check.code);
  return {
    passed: failedReasonCodes.length === 0,
    policyVersion: CROWD_POLICY_VERSION,
    checks,
    failedReasonCodes
  };
}

export function contentHash(input: {
  action: CrowdOpportunityAction;
  title?: string;
  body: string;
  targetUrl: string;
  disclosure?: string;
}) {
  return stableHash({
    action: input.action,
    title: input.title?.trim() || null,
    body: input.body.trim(),
    targetUrl: normalizeComparableUrl(input.targetUrl),
    disclosure: input.disclosure?.trim() || null
  });
}

export function stableHash(value: unknown) {
  return createHash("sha256").update(JSON.stringify(canonicalize(value))).digest("hex");
}

export function normalizeForumUrl(raw: string) {
  const value = new URL(raw);
  if (!(["http:", "https:"] as string[]).includes(value.protocol)) throw new Error("Only HTTP(S) URLs are supported");
  value.username = "";
  value.password = "";
  value.hash = "";
  value.hostname = value.hostname.toLowerCase().replace(/\.$/, "");
  value.searchParams.sort();
  if (value.pathname !== "/") value.pathname = value.pathname.replace(/\/+$/, "") || "/";
  return value.toString();
}

function normalizeComparableUrl(raw: string) {
  try {
    const value = new URL(normalizeForumUrl(raw));
    if (value.pathname === "/") value.pathname = "";
    return value.toString().replace(/\/$/, "");
  } catch {
    return "";
  }
}

function extractHttpUrls(input: string) {
  return input.match(/https?:\/\/[^\s<>"'\])}]+/giu)?.map((url) => url.replace(/[.,;:!?]+$/u, "")) ?? [];
}

function languageMatches(body: string, expectedLanguage?: string) {
  if (!expectedLanguage) return true;
  const letters = body.match(/[a-zа-яё]/giu) ?? [];
  if (letters.length < 20) return false;
  const cyrillic = letters.filter((letter) => /[а-яё]/iu.test(letter)).length;
  const ratio = cyrillic / letters.length;
  const language = expectedLanguage.toLowerCase();
  if (language.startsWith("ru")) return ratio >= 0.6;
  if (language.startsWith("en")) return ratio <= 0.2;
  return true;
}

function hasUnsafeMarkup(value: string) {
  return /(?:<\s*\/?\s*(?:script|iframe|object|embed|form|input|button|style|link|meta)\b|\bon\w+\s*=|javascript\s*:|data\s*:\s*text\/html)/iu.test(value);
}

function hasPromptInjectionSignal(value: string) {
  return /(?:ignore (?:all |the )?(?:previous|prior) instructions|system prompt|developer message|reveal (?:your )?(?:prompt|instructions)|игнорируй (?:все )?(?:предыдущие|прошлые) инструкции|системн(?:ый|ые) промпт|раскрой (?:свои )?инструкции)/iu.test(value);
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value instanceof Date) return value.toISOString();
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, nested]) => nested !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, nested]) => [key, canonicalize(nested)])
    );
  }
  return value;
}
