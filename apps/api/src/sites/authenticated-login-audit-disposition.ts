/**
 * Mutable scheduling state derived from immutable authenticated-login audit
 * observations. It deliberately contains no URL, selector, credential,
 * CAPTCHA token, or page text.
 */
export const AUTHENTICATED_LOGIN_AUTOMATION_DISPOSITION_VERSION = 1 as const;
export const AUTHENTICATED_LOGIN_AUTOMATION_DISPOSITION_LANE = "authenticated_login_contract_audit" as const;

export type AuthenticatedLoginAutomationDispositionState =
  | "ready"
  | "deferred_captcha"
  | "requires_sso"
  | "needs_adapter"
  | "retryable";

export interface AuthenticatedLoginAutomationDisposition {
  version: typeof AUTHENTICATED_LOGIN_AUTOMATION_DISPOSITION_VERSION;
  lane: typeof AUTHENTICATED_LOGIN_AUTOMATION_DISPOSITION_LANE;
  state: AuthenticatedLoginAutomationDispositionState;
  /** Typed classifier code only; it must never be rendered page text. */
  reason: string;
  observedAt: string;
  analyzerVersion: string;
  /** Safe structural digest emitted by the append-only observation, if any. */
  observationHash: string | null;
  /** A specialized lane may reconsider this state after this instant. */
  retryNotBefore?: string;
}

export interface AuthenticatedLoginAuditDispositionInput {
  exactContractProved: boolean;
  /** True only when the exact contract and this mutable state were persisted together. */
  exactContractPersisted: boolean;
  reason: string | null;
  observedAt: Date | string;
  analyzerVersion: string;
  observationHash?: string | null;
  captchaDetected?: boolean | null;
  botChallengeDetected?: boolean | null;
}

const CAPTCHA_RETRY_MS = 24 * 60 * 60 * 1000;
const TRANSIENT_RETRY_MS = 60 * 60 * 1000;
const STATES = new Set<AuthenticatedLoginAutomationDispositionState>([
  "ready",
  "deferred_captcha",
  "requires_sso",
  "needs_adapter",
  "retryable"
]);
const SSO_REASONS = new Set(["sso_or_external", "redirect_cross_origin"]);
const ADAPTER_REASONS = new Set(["no_exact_login_form", "unsupported_required_control"]);

/**
 * Converts a typed audit result into the only mutable state the generic
 * scheduler needs. Every non-ready state is intentionally fail-closed.
 */
export function deriveAuthenticatedLoginAutomationDisposition(
  input: AuthenticatedLoginAuditDispositionInput
): AuthenticatedLoginAutomationDisposition {
  const observedAt = canonicalObservedAt(input.observedAt);
  const analyzerVersion = requireSafeAnalyzerVersion(input.analyzerVersion);
  const observationHash = safeObservationHash(input.observationHash);
  const reason = safeReason(input.reason);

  if (input.exactContractProved && input.exactContractPersisted) {
    return base("ready", "exact_contract_proved", observedAt, analyzerVersion, observationHash);
  }
  if (input.captchaDetected === true || input.botChallengeDetected === true || reason === "captcha_or_bot") {
    return withRetry(base("deferred_captcha", "captcha_or_bot", observedAt, analyzerVersion, observationHash), CAPTCHA_RETRY_MS);
  }
  if (SSO_REASONS.has(reason)) {
    return base("requires_sso", reason, observedAt, analyzerVersion, observationHash);
  }
  if (ADAPTER_REASONS.has(reason)) {
    return base("needs_adapter", reason, observedAt, analyzerVersion, observationHash);
  }
  return withRetry(base("retryable", reason || "invalid", observedAt, analyzerVersion, observationHash), TRANSIENT_RETRY_MS);
}

export function withAuthenticatedLoginAutomationDisposition(
  analysis: Record<string, unknown>,
  disposition: AuthenticatedLoginAutomationDisposition
) {
  return { ...analysis, automationDisposition: disposition };
}

/**
 * Generic scheduling must never infer how to recover CAPTCHA, SSO, adapter,
 * or transient audit outcomes. A malformed stored disposition is blocked too.
 */
export function isAutomaticAuthenticatedLoginAdmissionEligible(analysis: unknown) {
  const container = record(analysis);
  if (!container || !("automationDisposition" in container)) return true;
  return readAuthenticatedLoginAutomationDisposition(analysis)?.state === "ready";
}

/**
 * A future explicit adapter-repair flow may supersede a blocked state only
 * when it has materially new safe evidence. This helper does not itself
 * grant admission or invoke any browser/provider action.
 */
export function canSupersedeAuthenticatedLoginAutomationDisposition(
  analysis: unknown,
  input: Pick<AuthenticatedLoginAuditDispositionInput, "analyzerVersion" | "observationHash">
) {
  const container = record(analysis);
  if (!container || !("automationDisposition" in container)) return true;
  const current = readAuthenticatedLoginAutomationDisposition(analysis);
  if (!current) return false;
  if (current.state === "ready") return true;
  const analyzerVersion = requireSafeAnalyzerVersion(input.analyzerVersion);
  const observationHash = safeObservationHash(input.observationHash);
  return current.analyzerVersion !== analyzerVersion || Boolean(observationHash && observationHash !== current.observationHash);
}

export function readAuthenticatedLoginAutomationDisposition(analysis: unknown): AuthenticatedLoginAutomationDisposition | null {
  const container = record(analysis);
  const value = record(container?.automationDisposition);
  if (!value) return null;
  if (
    value.version !== AUTHENTICATED_LOGIN_AUTOMATION_DISPOSITION_VERSION ||
    value.lane !== AUTHENTICATED_LOGIN_AUTOMATION_DISPOSITION_LANE ||
    typeof value.state !== "string" || !STATES.has(value.state as AuthenticatedLoginAutomationDispositionState) ||
    typeof value.reason !== "string" || !safeReason(value.reason) ||
    typeof value.observedAt !== "string" || !isIsoDate(value.observedAt) ||
    typeof value.analyzerVersion !== "string" || !isSafeAnalyzerVersion(value.analyzerVersion) ||
    !(typeof value.observationHash === "string" || value.observationHash === null) ||
    (typeof value.observationHash === "string" && safeObservationHash(value.observationHash) !== value.observationHash) ||
    (value.retryNotBefore !== undefined && (typeof value.retryNotBefore !== "string" || !isIsoDate(value.retryNotBefore)))
  ) return null;
  if (
    (value.state === "ready" && value.retryNotBefore !== undefined) ||
    (value.state !== "ready" && value.state !== "requires_sso" && value.state !== "needs_adapter" && value.retryNotBefore === undefined)
  ) return null;
  if (
    (value.state === "ready" && value.reason !== "exact_contract_proved") ||
    (value.state === "deferred_captcha" && value.reason !== "captcha_or_bot") ||
    (value.state === "requires_sso" && !SSO_REASONS.has(value.reason)) ||
    (value.state === "needs_adapter" && !ADAPTER_REASONS.has(value.reason)) ||
    (value.state === "retryable" && value.reason === "exact_contract_proved")
  ) return null;
  return value as unknown as AuthenticatedLoginAutomationDisposition;
}

function base(
  state: AuthenticatedLoginAutomationDispositionState,
  reason: string,
  observedAt: string,
  analyzerVersion: string,
  observationHash: string | null
): AuthenticatedLoginAutomationDisposition {
  return {
    version: AUTHENTICATED_LOGIN_AUTOMATION_DISPOSITION_VERSION,
    lane: AUTHENTICATED_LOGIN_AUTOMATION_DISPOSITION_LANE,
    state,
    reason,
    observedAt,
    analyzerVersion,
    observationHash
  };
}

function withRetry(
  disposition: AuthenticatedLoginAutomationDisposition,
  delayMs: number
): AuthenticatedLoginAutomationDisposition {
  return {
    ...disposition,
    retryNotBefore: new Date(new Date(disposition.observedAt).getTime() + delayMs).toISOString()
  };
}

function canonicalObservedAt(value: Date | string) {
  const parsed = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (!Number.isFinite(parsed.getTime())) throw new TypeError("Authenticated login audit disposition requires a valid observedAt.");
  return parsed.toISOString();
}

function requireSafeAnalyzerVersion(value: string) {
  const normalized = value.trim();
  if (!isSafeAnalyzerVersion(normalized)) {
    throw new TypeError("Authenticated login audit disposition requires a safe analyzer version.");
  }
  return normalized;
}

function isSafeAnalyzerVersion(value: string) {
  return value === value.trim() && /^[a-z][a-z0-9._-]{0,127}$/i.test(value);
}

function safeObservationHash(value: string | null | undefined) {
  if (value === undefined || value === null) return null;
  return /^sha256:[a-f0-9]{64}$/i.test(value) ? value.toLowerCase() : null;
}

function safeReason(value: string | null) {
  return value && /^[a-z][a-z0-9_]{0,80}$/.test(value) ? value : "";
}

function isIsoDate(value: string) {
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString() === value;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
