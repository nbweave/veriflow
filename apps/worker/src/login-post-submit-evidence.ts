/** Finite post-submit category. A bare "navigation" substring is not context destruction. */
export type LoginPostSubmitStage = "submit" | "settle" | "evidence" | "observe" | "auth_save";
export type LoginPostSubmitErrorCategory = "execution_context_destroyed" | "target_closed" | "timeout" | "unknown";

export function loginPostSubmitErrorCategory(error: unknown): LoginPostSubmitErrorCategory {
  const message = error instanceof Error ? error.message : "";
  const name = error instanceof Error ? error.name : "";
  if (message.includes("Execution context was destroyed")) return "execution_context_destroyed";
  if (name === "TargetClosedError" || message.includes("Target page, context or browser has been closed") || message.includes("Target closed")) return "target_closed";
  if (name === "TimeoutError") return "timeout";
  return "unknown";
}

const RECEIPT_DIAGNOSTIC = /^[a-z0-9][a-z0-9:_-]{0,159}$/u;
const RECEIPT_DIAGNOSTIC_FALLBACK = "login_submit:unrecorded";

/** Receipt diagnosticRef grammar. Pipes become colons before any other character is dropped. */
export function boundLoginPostSubmitDiagnostic(value: string) {
  const sanitized = value.replace(/\|/gu, ":").replace(/[^a-z0-9:_-]/gu, "").slice(0, 160);
  return RECEIPT_DIAGNOSTIC.test(sanitized) ? sanitized : RECEIPT_DIAGNOSTIC_FALLBACK;
}

export function loginPostSubmitBlockerSuffix(codes: readonly string[]) {
  const parts: string[] = [];
  if (codes.includes("CAPTCHA")) parts.push("blocker:captcha");
  if (codes.includes("MFA")) parts.push("blocker:otp");
  return parts.length ? `:${parts.join(":")}` : "";
}

/**
 * The navigation token of a submit-stage failure: "1" when the passive watch's own observation counted at least one
 * main-frame navigation request, "0" when it counted none, "u" when there is no observation or its count is malformed.
 * Any main-frame request: not the admitted login form, not click causality, not a site effect, not authentication.
 * Only this fixed token leaves; never the count.
 */
export type LoginNavigationIndicator = "1" | "0" | "u";
export function loginNavigationIndicator(observation: unknown): LoginNavigationIndicator {
  try {
    if (observation === null || typeof observation !== "object") return "u";
    const navigations = (observation as { readonly navigations?: unknown }).navigations;
    return typeof navigations === "number" && Number.isSafeInteger(navigations) && navigations >= 0 ? (navigations > 0 ? "1" : "0") : "u";
  } catch { return "u"; }
}

export function loginPostSubmitExceptionDiagnostic(
  reply: string,
  stage: LoginPostSubmitStage,
  category: LoginPostSubmitErrorCategory,
  marker: "evidence:unobserved" | "state:unobserved" | null,
  blockerSuffix = "",
  navigation: LoginNavigationIndicator | null = null,
) {
  const base = marker ? `${reply}:stage:${stage}:error:${category}:${marker}` : `${reply}:stage:${stage}:error:${category}`;
  // Last, so stage/error/marker stay complete; the longest submit form is 121 characters, well inside the 160 bound.
  return boundLoginPostSubmitDiagnostic(`${base}${blockerSuffix}${navigation ? `:nav:${navigation}` : ""}`);
}

/** True only while nowMs is strictly before deadlineAtMs. A reached deadline or a NaN deadline is not live. */
export function loginClaimLive(nowMs: number, deadlineAtMs: number) {
  return nowMs < deadlineAtMs;
}

/**
 * At most one read-only recovery, and only for execution-context destruction while the claim is live.
 * Timeout, target-closed, and unknown do not retry. An expired claim does not start another read or complete.
 */
export function loginPostSubmitMayRecover(input: {
  readonly alreadyRecovered: boolean;
  readonly category: LoginPostSubmitErrorCategory;
  readonly nowMs: number;
  readonly deadlineAtMs: number;
}) {
  return !input.alreadyRecovered
    && input.category === "execution_context_destroyed"
    && loginClaimLive(input.nowMs, input.deadlineAtMs);
}

export type LoginReplyStatusClass = "NONE" | "1XX" | "2XX" | "3XX" | "4XX" | "5XX";
export type LoginReplyCounts = { requests: number; finished: number; failed: number; pending: number; statusClass: LoginReplyStatusClass };
export type LoginReplyObservation = { login: LoginReplyCounts; other: LoginReplyCounts; navigations: number };

/**
 * What an uncertain login records about its reply: login_submit:<state>:<status class>:<login requests>:<other requests>,
 * e.g. login_submit:replied:2xx:1:0. The state and class come from the login requests; with none, from the other ones,
 * prefixed uncorrelated_. Counts are capped at 9. An observation only: never proof of a rejection, and HTTP 2xx alone does not complete.
 */
export function loginReplyDiagnostic(observation: LoginReplyObservation) {
  const state = (counts: LoginReplyCounts, prefix: string) => `${prefix}${counts.pending > 0 ? "reply_pending" : counts.finished > 0 ? "replied" : "reply_failed"}`;
  const correlated = observation.login.requests > 0;
  const reply = correlated ? state(observation.login, "") : observation.other.requests > 0 ? state(observation.other, "uncorrelated_")
    : observation.navigations > 0 ? "navigated" : "no_request";
  const status = (correlated ? observation.login : observation.other).statusClass;
  return `login_submit:${reply}:${status.toLowerCase()}:${Math.min(observation.login.requests, 9)}:${Math.min(observation.other.requests, 9)}`;
}
