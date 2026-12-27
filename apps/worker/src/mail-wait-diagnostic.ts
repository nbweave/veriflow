/**
 * The worker's copy of the mail-wait diagnostic allowlist (W3). The API states the diagnostic on a TIMEOUT answer of
 * the mail wait (apps/api/src/worker/mail-wait-diagnostic.ts owns the sets; a parity test keeps the two identical).
 * The worker trusts nothing it receives: it rebuilds the value from set members and literal booleans only, so free
 * text can never reach its stop fact. Unknown members become UNKNOWN.
 */
export const MAIL_WAIT_RESULT_KINDS = ["LINK", "CODE", "NONE", "STALE_MESSAGE", "RECIPIENT_MISMATCH", "UNSAFE_MESSAGE", "AMBIGUOUS", "UNSUPPORTED", "FAILED", "UNKNOWN"] as const;
export const MAIL_WAIT_STAGES = ["PREFLIGHT", "CONNECT", "AUTH", "SESSION", "SELECT", "SEARCH", "FETCH", "PARSE", "CLASSIFY", "BIND", "UNKNOWN"] as const;
export const MAIL_WAIT_REASONS = [
  "NO_RELATED_MESSAGE", "RELATED_UNUSABLE", "MULTIPLE_ARTIFACTS", "CONFLICTING_FRESH", "MULTIPLE_CANDIDATES", "UNSAFE_ARTIFACT", "RECIPIENT_MISMATCH", "STALE_MESSAGE",
  "TLS_FAILED", "NETWORK_FAILED", "NETWORK_TIMEOUT", "AUTH_REJECTED", "COMMAND_REJECTED", "COMMAND_TIMEOUT", "DEADLINE_REACHED", "PARSE_FAILED",
  "REQUEST_INVALID", "SECRET_UNAVAILABLE", "BINDING_INVALID", "ARTIFACT_REJECTED", "UNKNOWN",
] as const;

export type MailWaitDiagnostic = Readonly<{
  resultKind: (typeof MAIL_WAIT_RESULT_KINDS)[number];
  stage: (typeof MAIL_WAIT_STAGES)[number];
  reason: (typeof MAIL_WAIT_REASONS)[number];
  evidence: Readonly<{ attempted: boolean; authenticated: boolean; mailboxRead: boolean }>;
}>;

function member<T extends string>(set: ReadonlyArray<T>, value: unknown): T {
  return typeof value === "string" && (set as ReadonlyArray<string>).includes(value) ? value as T : "UNKNOWN" as T;
}

export function toMailWaitDiagnostic(value: unknown): MailWaitDiagnostic {
  const record = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const evidence = record.evidence && typeof record.evidence === "object" && !Array.isArray(record.evidence) ? record.evidence as Record<string, unknown> : {};
  return Object.freeze({
    resultKind: member(MAIL_WAIT_RESULT_KINDS, record.resultKind),
    stage: member(MAIL_WAIT_STAGES, record.stage),
    reason: member(MAIL_WAIT_REASONS, record.reason),
    evidence: Object.freeze({ attempted: evidence.attempted === true, authenticated: evidence.authenticated === true, mailboxRead: evidence.mailboxRead === true }),
  });
}

/** The diagnostic a TIMEOUT answer states, validated; undefined when the answer states none (an older API). */
export function timeoutAnswerMailDiagnostic(answer: unknown): MailWaitDiagnostic | undefined {
  if (!answer || typeof answer !== "object" || !("diagnostic" in answer)) return undefined;
  const value = (answer as { diagnostic?: unknown }).diagnostic;
  return value === undefined ? undefined : toMailWaitDiagnostic(value);
}
