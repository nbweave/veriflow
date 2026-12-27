export const PUBLIC_PLACEMENT_VISIBILITY_FAILURE_REASON = "Placed URL does not publicly render the target link";
export const CONTENT_ASSERTION_FAILURE_PREFIX = "Expected page content to contain";
export const NETWORK_PREFLIGHT_FAILURE_PREFIX = "network_preflight:";
export const PROFILE_PLACEMENT_DISCOVERY_FAILURE_REASON = "Could not discover profile placement fields after registration";
export const PLACEMENT_INSTRUCTIONS_FAILURE_REASON = "Could not follow placement instructions";
export const HARD_TIMEOUT_FAILURE_PREFIX = "Job exceeded hard timeout";
export const PAGE_GOTO_NETWORK_FAILURE_PREFIX = "page.goto: net::";
export const PAGE_GOTO_TIMEOUT_FAILURE_PREFIX = "page.goto: Timeout";
export const VISIBLE_TARGET_MISSING_FAILURE_PREFIX = "Visible target not found for ";

const DOMAIN_LEVEL_AUTO_QUEUE_BLOCK_REASONS = new Set([
  "auto_queue_block:public_url_not_immediate",
  "auto_queue_block:network_preflight",
  "auto_queue_block:captcha_detected",
  "auto_queue_block:runtime_navigation_failure",
  "auto_queue_block:hard_timeout",
  "auto_queue_block:visible_target_missing"
]);

export function isPublicPlacementVisibilityFailure(message: unknown): boolean {
  const normalized = normalizeFailureMessage(message);
  if (!normalized) return false;
  return (
    normalized.includes(PUBLIC_PLACEMENT_VISIBILITY_FAILURE_REASON) ||
    new RegExp(`\\b${escapeRegExp(CONTENT_ASSERTION_FAILURE_PREFIX)}\\s+https?://\\S+`, "i").test(normalized)
  );
}

export function normalizePublicPlacementVisibilityFailureReason(message: string): string {
  const normalized = normalizeFailureMessage(message) ?? message;
  if (!isPublicPlacementVisibilityFailure(normalized) || normalized.includes(PUBLIC_PLACEMENT_VISIBILITY_FAILURE_REASON)) return normalized;
  return `${PUBLIC_PLACEMENT_VISIBILITY_FAILURE_REASON}; ${normalized}`;
}

export function deriveCandidateAutoQueueBlockReasons(candidate: { reason?: unknown }): string[] {
  const reasons = [];
  if (isPublicPlacementVisibilityFailure(candidate.reason)) reasons.push("auto_queue_block:public_url_not_immediate");
  if (isNetworkPreflightFailure(candidate.reason)) reasons.push("auto_queue_block:network_preflight");
  if (isProfilePlacementDiscoveryFailure(candidate.reason)) reasons.push("auto_queue_block:profile_fields_unresolved");
  if (isPlacementInstructionsFailure(candidate.reason)) reasons.push("auto_queue_block:placement_instructions_unresolved");
  if (isCaptchaDetectedFailure(candidate.reason)) reasons.push("auto_queue_block:captcha_detected");
  if (isRuntimeNavigationFailure(candidate.reason)) reasons.push("auto_queue_block:runtime_navigation_failure");
  if (isHardTimeoutFailure(candidate.reason)) reasons.push("auto_queue_block:hard_timeout");
  if (isVisibleTargetMissingFailure(candidate.reason)) reasons.push("auto_queue_block:visible_target_missing");
  return reasons;
}

export function hasDomainLevelAutoQueueBlockReason(candidate: { reason?: unknown }): boolean {
  return deriveCandidateAutoQueueBlockReasons(candidate).some((reason) => DOMAIN_LEVEL_AUTO_QUEUE_BLOCK_REASONS.has(reason));
}

export function isNetworkPreflightFailure(message: unknown): boolean {
  return normalizeFailureMessage(message)?.includes(NETWORK_PREFLIGHT_FAILURE_PREFIX) === true;
}

export function isProfilePlacementDiscoveryFailure(message: unknown): boolean {
  return normalizeFailureMessage(message)?.includes(PROFILE_PLACEMENT_DISCOVERY_FAILURE_REASON) === true;
}

export function isPlacementInstructionsFailure(message: unknown): boolean {
  return normalizeFailureMessage(message)?.includes(PLACEMENT_INSTRUCTIONS_FAILURE_REASON) === true;
}

export function isHardTimeoutFailure(message: unknown): boolean {
  return normalizeFailureMessage(message)?.startsWith(HARD_TIMEOUT_FAILURE_PREFIX) === true;
}

export function isCaptchaDetectedFailure(message: unknown): boolean {
  const normalized = normalizeFailureMessage(message)?.toLowerCase();
  return normalized ? /\b(?:captcha|recaptcha|hcaptcha|turnstile)\b/.test(normalized) : false;
}

export function isRuntimeNavigationFailure(message: unknown): boolean {
  const normalized = normalizeFailureMessage(message);
  if (!normalized) return false;
  return normalized.startsWith(PAGE_GOTO_NETWORK_FAILURE_PREFIX) || normalized.startsWith(PAGE_GOTO_TIMEOUT_FAILURE_PREFIX);
}

export function isVisibleTargetMissingFailure(message: unknown): boolean {
  return normalizeFailureMessage(message)?.startsWith(VISIBLE_TARGET_MISSING_FAILURE_PREFIX) === true;
}

function normalizeFailureMessage(message: unknown) {
  // Historical intake rows can contain a structured reason instead of text.
  // A blocker classifier must treat such a row as unknown, not crash a whole
  // registration-only wave while calling String.prototype methods on it.
  if (typeof message !== "string") return undefined;
  const normalized = message.replace(/\s+/g, " ").trim();
  return normalized || undefined;
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
