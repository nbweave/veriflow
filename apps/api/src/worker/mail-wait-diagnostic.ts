/**
 * The finite diagnostic of one mail wait (W3): what the wait ended with (resultKind), where (stage) and why (reason),
 * plus what the source evidence demonstrated. It is built where the evidence is (the IMAP reader, the poll loop, the
 * backend and the broker) and carried unchanged to the API answer, the worker's stop fact and the durable attempt.
 *
 * Privacy contract: every value is a member of a fixed set below. Nothing from an exception message, a server
 * response text, an address, a message body, a URL, a link token, a code, a password or a secret reference can enter
 * it; anything that is not a member becomes UNKNOWN (toMailWaitDiagnostic), and evidence flags are true only for a
 * literal `true`.
 *
 * Compatibility: the existing free-text `reason` strings (and the worker's diagnosticRef built from them, which the
 * reducer and the durable settle still match) are unchanged; this diagnostic travels next to them.
 *
 * Evidence (cumulative over one poll):
 * - attempted: a mailbox pass was started (or, for a backend answer, the backend's poll returned);
 * - authenticated: an ImapFlow connect() resolved in some pass (it includes LOGIN) or a pass failed after it;
 * - mailboxRead: some pass finished at least one mailbox (SELECT and a SEARCH that answered) and classified.
 * Nothing here proves a valid bound artifact: only an issued broker artifact does.
 */
export const MAIL_WAIT_RESULT_KINDS = ["LINK", "CODE", "NONE", "STALE_MESSAGE", "RECIPIENT_MISMATCH", "UNSAFE_MESSAGE", "AMBIGUOUS", "UNSUPPORTED", "FAILED", "UNKNOWN"] as const;
/** SESSION: post-LOGIN session setup inside ImapFlow connect() (CAPABILITY/ENABLE/NAMESPACE). */
export const MAIL_WAIT_STAGES = ["PREFLIGHT", "CONNECT", "AUTH", "SESSION", "SELECT", "SEARCH", "FETCH", "PARSE", "CLASSIFY", "BIND", "UNKNOWN"] as const;
export const MAIL_WAIT_REASONS = [
  "NO_RELATED_MESSAGE", "RELATED_UNUSABLE", "MULTIPLE_ARTIFACTS", "CONFLICTING_FRESH", "MULTIPLE_CANDIDATES", "UNSAFE_ARTIFACT", "RECIPIENT_MISMATCH", "STALE_MESSAGE",
  "TLS_FAILED", "NETWORK_FAILED", "NETWORK_TIMEOUT", "AUTH_REJECTED", "COMMAND_REJECTED", "COMMAND_TIMEOUT", "DEADLINE_REACHED", "PARSE_FAILED",
  "REQUEST_INVALID", "SECRET_UNAVAILABLE", "BINDING_INVALID", "ARTIFACT_REJECTED", "UNKNOWN",
] as const;

export type MailWaitResultKind = (typeof MAIL_WAIT_RESULT_KINDS)[number];
export type MailWaitStage = (typeof MAIL_WAIT_STAGES)[number];
export type MailWaitReason = (typeof MAIL_WAIT_REASONS)[number];
export type MailWaitEvidence = Readonly<{ attempted: boolean; authenticated: boolean; mailboxRead: boolean }>;
export type MailWaitDiagnostic = Readonly<{ resultKind: MailWaitResultKind; stage: MailWaitStage; reason: MailWaitReason; evidence: MailWaitEvidence }>;

const NO_EVIDENCE: MailWaitEvidence = Object.freeze({ attempted: false, authenticated: false, mailboxRead: false });

function member<T extends string>(set: ReadonlyArray<T>, value: unknown): T | null {
  return typeof value === "string" && (set as ReadonlyArray<string>).includes(value) ? value as T : null;
}

export function mailWaitDiagnostic(resultKind: MailWaitResultKind, stage: MailWaitStage, reason: MailWaitReason, evidence: Partial<MailWaitEvidence> = {}): MailWaitDiagnostic {
  return toMailWaitDiagnostic({ resultKind, stage, reason, evidence });
}

/** The allowlist validator: a fresh frozen value built only from set members and literal booleans. */
export function toMailWaitDiagnostic(value: unknown): MailWaitDiagnostic {
  const record = value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const evidence = record.evidence && typeof record.evidence === "object" && !Array.isArray(record.evidence) ? record.evidence as Record<string, unknown> : {};
  return Object.freeze({
    resultKind: member(MAIL_WAIT_RESULT_KINDS, record.resultKind) ?? "UNKNOWN",
    stage: member(MAIL_WAIT_STAGES, record.stage) ?? "UNKNOWN",
    reason: member(MAIL_WAIT_REASONS, record.reason) ?? "UNKNOWN",
    evidence: Object.freeze({ attempted: evidence.attempted === true, authenticated: evidence.authenticated === true, mailboxRead: evidence.mailboxRead === true }),
  });
}

/** `<resultKind>:<stage>:<reason>`: the mailbox health reason (F5), composed only of set members. */
export function mailWaitHealthReason(diagnostic: MailWaitDiagnostic): string {
  const valid = toMailWaitDiagnostic(diagnostic);
  return `${valid.resultKind}:${valid.stage}:${valid.reason}`;
}

/* In-process carriage between the reader, the poll loop and the backend. A side table (not a property) keeps the
 * existing result and error shapes byte-identical for every current consumer, and is never serialised. */
const attached = new WeakMap<object, MailWaitDiagnostic>();

export function attachMailWaitDiagnostic<T>(target: T, diagnostic: MailWaitDiagnostic): T {
  if (target && typeof target === "object") attached.set(target, toMailWaitDiagnostic(diagnostic));
  return target;
}

export function mailWaitDiagnosticOf(target: unknown): MailWaitDiagnostic | undefined {
  return target && typeof target === "object" ? attached.get(target) : undefined;
}

/** The IMAP stage a reader error happened in, set by the reader where it knows it. */
const stages = new WeakMap<object, MailWaitStage>();

export function tagMailWaitStage<T>(error: T, stage: MailWaitStage): T {
  if (error && typeof error === "object" && !stages.has(error)) stages.set(error, stage);
  return error;
}

export function mailWaitStageOf(error: unknown): MailWaitStage | undefined {
  return error && typeof error === "object" ? stages.get(error) : undefined;
}

/** The classifier's outcomes (classifySprint500VerificationMessages), an exact closed mapping. */
const CLASSIFIED: ReadonlyMap<string, Readonly<{ resultKind: MailWaitResultKind; reason: MailWaitReason }>> = new Map([
  ["none|no related verification message", { resultKind: "NONE", reason: "NO_RELATED_MESSAGE" }],
  ["unsupported|related message has no supported link or code", { resultKind: "UNSUPPORTED", reason: "RELATED_UNUSABLE" }],
  ["ambiguous|multiple verification artifacts in one message", { resultKind: "AMBIGUOUS", reason: "MULTIPLE_ARTIFACTS" }],
  ["ambiguous|equally fresh verification messages conflict", { resultKind: "AMBIGUOUS", reason: "CONFLICTING_FRESH" }],
  ["ambiguous|more than one verification candidate", { resultKind: "AMBIGUOUS", reason: "MULTIPLE_CANDIDATES" }],
  ["unsafe_message|verification message contains no safe same-site artifact", { resultKind: "UNSAFE_MESSAGE", reason: "UNSAFE_ARTIFACT" }],
  ["recipient_mismatch|verification message recipient does not match current credential", { resultKind: "RECIPIENT_MISMATCH", reason: "RECIPIENT_MISMATCH" }],
  ["stale_message|verification message predates current submit", { resultKind: "STALE_MESSAGE", reason: "STALE_MESSAGE" }],
]);

/** The diagnostic of a finished mailbox pass, from the classifier's own (kind, reason) pair. */
export function classifiedMailWaitDiagnostic(result: { kind: string; reason?: string }, evidence: Partial<MailWaitEvidence>): MailWaitDiagnostic {
  if (result.kind === "link") return mailWaitDiagnostic("LINK", "CLASSIFY", "UNKNOWN", evidence);
  if (result.kind === "code") return mailWaitDiagnostic("CODE", "CLASSIFY", "UNKNOWN", evidence);
  const known = CLASSIFIED.get(`${result.kind}|${result.reason ?? ""}`);
  const kind = member(MAIL_WAIT_RESULT_KINDS, result.kind.toUpperCase());
  return mailWaitDiagnostic(known?.resultKind ?? kind ?? "UNKNOWN", "CLASSIFY", known?.reason ?? "UNKNOWN", evidence);
}

const TLS_CODES = new Set([
  "SELF_SIGNED_CERT_IN_CHAIN", "DEPTH_ZERO_SELF_SIGNED_CERT", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "ERR_TLS_CERT_ALTNAME_INVALID", "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID", "CERT_UNTRUSTED", "CERT_REJECTED", "CERT_SIGNATURE_FAILURE", "CERT_CHAIN_TOO_LONG",
  "INVALID_CA", "HOSTNAME_MISMATCH", "ERR_TLS_HANDSHAKE_TIMEOUT", "STARTTLS_INJECTION",
]);
/* ClosedAfterConnectTLS/Text: ImapFlow's "Unexpected close" of a pending connect(), named after whether the socket was
 * already TLS-secured (for example after an untagged BYE). A close, not a certificate or handshake failure. */
const NETWORK_CODES = new Set(["ECONNREFUSED", "ECONNRESET", "ENOTFOUND", "EHOSTUNREACH", "ENETUNREACH", "EAI_AGAIN", "EPIPE", "NoConnection", "EConnectionClosed", "ClosedAfterConnectTLS", "ClosedAfterConnectText", "ProxyError"]);
/** The RFC 5530 response codes that are a verdict on the credentials themselves. Every other code on a refused LOGIN
 * (UNAVAILABLE, LIMIT, INUSE, SERVERBUG, CONTACTADMIN, PRIVACYREQUIRED, ...) is a temporary or server-side refusal. */
const CREDENTIAL_REJECTION_CODES = new Set(["AUTHENTICATIONFAILED", "AUTHORIZATIONFAILED", "EXPIRED"]);

/**
 * True only for a server's credential verdict on LOGIN/AUTHENTICATE: ImapFlow's typed `authenticationFailed` on a tagged
 * NO that carries a credential response code, or a plain NO with no code at all. ImapFlow sets `authenticationFailed`
 * on every LOGIN failure, including a NO [UNAVAILABLE]/[LIMIT] and a connection lost mid-command, so the flag alone
 * is not a credential rejection (F1, as narrowed by the W3 review).
 */
export function imapCredentialRejected(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as Record<string, unknown>;
  if (record.authenticationFailed !== true || record.responseStatus !== "NO") return false;
  const code = record.serverResponseCode;
  return code === undefined || code === false || code === null || (typeof code === "string" && CREDENTIAL_REJECTION_CODES.has(code.toUpperCase()));
}
const NETWORK_TIMEOUT_CODES = new Set(["ETIMEDOUT", "ETIMEOUT", "CONNECT_TIMEOUT", "GREETING_TIMEOUT", "UPGRADE_TIMEOUT"]);
/** The reader's command labels (withImapCommandDeadline) and the stage each one stands for. */
const COMMAND_STAGES: ReadonlyMap<string, MailWaitStage> = new Map([["LOGIN", "AUTH"], ["SELECT", "SELECT"], ["UID_SEARCH", "SEARCH"], ["UID_FETCH", "FETCH"]]);

/**
 * Where and why an IMAP pass failed, from typed fields first: ImapFlow's credential verdict (imapCredentialRejected), its
 * responseStatus, the
 * socket/TLS err.code, then the reader's own command-label messages, and only then the product's existing message
 * patterns. It reads no responseText, executedCommand or other server text into its output.
 */
export function classifyImapError(error: unknown, fallbackStage: MailWaitStage = "UNKNOWN"): Readonly<{ stage: MailWaitStage; reason: MailWaitReason }> {
  const record = error && typeof error === "object" ? error as Record<string, unknown> : {};
  const tagged = mailWaitStageOf(error) ?? fallbackStage;
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const code = typeof record.code === "string" ? record.code : "";
  const label = /^(?:imap_poll_deadline_reached|imap_command_timeout|imap_command_failed):([A-Z_]+)(?::|$)/u.exec(message)?.[1];
  const labelled = label ? COMMAND_STAGES.get(label) : undefined;
  const connectStage = (stage: MailWaitStage) => stage === "AUTH" || stage === "UNKNOWN" ? "CONNECT" : stage;
  if (message.startsWith("imap_poll_deadline_reached:")) return { stage: tagged !== "UNKNOWN" ? tagged : labelled ?? "UNKNOWN", reason: "DEADLINE_REACHED" };
  if (message.startsWith("imap_command_timeout:")) return { stage: tagged !== "UNKNOWN" ? tagged : labelled ?? "UNKNOWN", reason: "COMMAND_TIMEOUT" };
  if (imapCredentialRejected(error)) return { stage: "AUTH", reason: "AUTH_REJECTED" };
  if (TLS_CODES.has(code) || code.startsWith("ERR_SSL_") || code.startsWith("ERR_TLS_")) return { stage: "CONNECT", reason: "TLS_FAILED" };
  if (NETWORK_TIMEOUT_CODES.has(code)) return { stage: connectStage(tagged), reason: "NETWORK_TIMEOUT" };
  if (NETWORK_CODES.has(code)) return { stage: connectStage(tagged), reason: "NETWORK_FAILED" };
  if (record.responseStatus === "NO" || record.responseStatus === "BAD") return { stage: tagged, reason: "COMMAND_REJECTED" };
  // A refused LOGIN (the older reader's label) is an authentication rejection, as activationPollFailureReason has it.
  if (message.startsWith("imap_command_failed:")) return labelled === "AUTH" ? { stage: "AUTH", reason: "AUTH_REJECTED" } : { stage: tagged !== "UNKNOWN" ? tagged : labelled ?? "UNKNOWN", reason: "COMMAND_REJECTED" };
  if (tagged === "PARSE") return { stage: "PARSE", reason: "PARSE_FAILED" };
  // The product's existing message patterns (activationPollFailureReason), as a last resort; the output stays finite.
  if (/authenticationfailed|invalid credentials?|invalid (?:user|password)|login rejected|auth(?:entication)? failed/iu.test(message)) return { stage: "AUTH", reason: "AUTH_REJECTED" };
  if (/certificate (?:has expired|is not yet valid|verify failed)|self[- ]signed|unable to verify|hostname.*certificate|tls_certificate/iu.test(message)) return { stage: "CONNECT", reason: "TLS_FAILED" };
  if (/timeout|timed out/iu.test(message)) return { stage: connectStage(tagged), reason: "NETWORK_TIMEOUT" };
  if (/connect|socket|network|econn|dns|enotfound|eof|tls|ssl|imap_not_connected/iu.test(message)) return { stage: connectStage(tagged), reason: "NETWORK_FAILED" };
  return { stage: tagged, reason: "UNKNOWN" };
}

/** Exact refusal codes the backend and the broker throw, and what each one is. Anything else is FAILED/UNKNOWN/UNKNOWN. */
const REFUSALS: ReadonlyMap<string, Readonly<{ resultKind: MailWaitResultKind; stage: MailWaitStage; reason: MailWaitReason }>> = new Map([
  ["production_imap_ambiguous", { resultKind: "AMBIGUOUS", stage: "CLASSIFY", reason: "UNKNOWN" }],
  ["production_imap_unsafe_message", { resultKind: "UNSAFE_MESSAGE", stage: "CLASSIFY", reason: "UNSAFE_ARTIFACT" }],
  ["production_imap_recipient_mismatch", { resultKind: "RECIPIENT_MISMATCH", stage: "CLASSIFY", reason: "RECIPIENT_MISMATCH" }],
  ["production_imap_timeout_invalid", { resultKind: "FAILED", stage: "PREFLIGHT", reason: "REQUEST_INVALID" }],
  ["mail_timeout_invalid", { resultKind: "FAILED", stage: "PREFLIGHT", reason: "REQUEST_INVALID" }],
  ["production_imap_mailbox_binding_invalid", { resultKind: "FAILED", stage: "PREFLIGHT", reason: "BINDING_INVALID" }],
  ["production_imap_domain_binding_invalid", { resultKind: "FAILED", stage: "PREFLIGHT", reason: "BINDING_INVALID" }],
  ["EMAIL_VERIFICATION_RESERVATION_INVALID", { resultKind: "FAILED", stage: "PREFLIGHT", reason: "BINDING_INVALID" }],
  ["production_imap_secret_unavailable", { resultKind: "FAILED", stage: "PREFLIGHT", reason: "SECRET_UNAVAILABLE" }],
]);

/** The diagnostic of a thrown refusal: the one attached at its source, else the exact-code table, else UNKNOWN. */
export function refusalMailWaitDiagnostic(error: unknown): MailWaitDiagnostic {
  const own = mailWaitDiagnosticOf(error);
  if (own) return own;
  const message = error instanceof Error ? error.message : "";
  const known = REFUSALS.get(message);
  return known ? mailWaitDiagnostic(known.resultKind, known.stage, known.reason) : mailWaitDiagnostic("FAILED", "UNKNOWN", "UNKNOWN");
}
