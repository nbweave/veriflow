/**
 * Root2692 login-email-confirmation/v1. ONE ordinary e-mail-code confirmation that a site shows right after the bound
 * credential's own LOGIN_SUBMIT, on the SAME live page, inside the same claim. It exists only under an explicit,
 * separately scoped capability (conveyor policy `loginEmailConfirmation`), never by default, and never for an identity
 * discovery that does not carry it.
 * - The code comes only from the credential's own bound EmailAccount (SiteAccountCredential.emailAccountId), read
 *   server-side through the existing IMAP backend. No registration mailbox is reserved and no registration lineage is
 *   created. The worker never sees a mailbox secret; it sees one code value, transiently, as for VERIFY_EMAIL.
 * - At most one admitted LOGIN_EMAIL_CONFIRMATION_SUBMIT per work. No resend, no second login, no replay.
 * - A consumed code, or the code form disappearing, is NOT account identity proof. Discovery still only observes.
 * - The code value never appears in a fact, diagnostic, log or artifact. Only the finite report below travels.
 */
export const LOGIN_EMAIL_CONFIRMATION_CAPABILITY_SCHEMA = "veriflow-login-email-confirmation-capability/v1" as const;
export const LOGIN_EMAIL_CONFIRMATION_OPERATION = "LOGIN_EMAIL_CONFIRMATION_SUBMIT" as const;
export const LOGIN_EMAIL_CONFIRMATION_MAILBOX_SOURCE = "CREDENTIAL_BOUND_EMAIL_ACCOUNT" as const;
/** The artifact purpose recorded server-side; a registration (VERIFY_EMAIL) artifact never has it. */
export const LOGIN_EMAIL_CONFIRMATION_PURPOSE = "LOGIN_EMAIL_CONFIRMATION" as const;
/** The IMAP backend's own poll bounds (production-imap-activation-backend.ts poll()). */
export const LOGIN_EMAIL_CONFIRMATION_MIN_WAIT_MS = 5_000;
export const LOGIN_EMAIL_CONFIRMATION_MAX_WAIT_MS = 120_000;
/** The same code shape the broker accepts for OTP artifacts (production-mail-broker.ts). */
export const LOGIN_EMAIL_CONFIRMATION_CODE = /^\d{4,12}$/u;
export const LOGIN_EMAIL_CONFIRMATION_ARTIFACT_REF = /^[a-f0-9]{24}$/u;

export type LoginEmailConfirmationCapability = Readonly<{
  schema: typeof LOGIN_EMAIL_CONFIRMATION_CAPABILITY_SCHEMA;
  /** The exact SiteAccountCredential id this capability is for. */
  credentialRef: string;
  /** The canonical site host, lower case. */
  siteHost: string;
  mailboxSource: typeof LOGIN_EMAIL_CONFIRMATION_MAILBOX_SOURCE;
  maxConfirmationSubmits: 1;
  expiresAt: string;
}>;

const CAPABILITY_KEYS = "credentialRef,expiresAt,mailboxSource,maxConfirmationSubmits,schema,siteHost";
const OPAQUE_REF = /^[A-Za-z0-9_-]{1,128}$/u;
const HOST = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/u;

function plain(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

/** Strict, closed parse. Anything else, including extra keys, is no capability at all (null). */
export function parseLoginEmailConfirmationCapability(value: unknown): LoginEmailConfirmationCapability | null {
  if (!plain(value) || Object.keys(value).sort().join(",") !== CAPABILITY_KEYS) return null;
  const { schema, credentialRef, siteHost, mailboxSource, maxConfirmationSubmits, expiresAt } = value;
  if (schema !== LOGIN_EMAIL_CONFIRMATION_CAPABILITY_SCHEMA || mailboxSource !== LOGIN_EMAIL_CONFIRMATION_MAILBOX_SOURCE || maxConfirmationSubmits !== 1) return null;
  if (typeof credentialRef !== "string" || !OPAQUE_REF.test(credentialRef)) return null;
  if (typeof siteHost !== "string" || !HOST.test(siteHost)) return null;
  if (typeof expiresAt !== "string" || expiresAt.length > 40 || !Number.isFinite(Date.parse(expiresAt))) return null;
  return Object.freeze({ schema, credentialRef, siteHost, mailboxSource, maxConfirmationSubmits, expiresAt });
}

/** Whether a parsed capability covers exactly this credential, this site host and this instant. */
export function loginEmailConfirmationCapabilityApplies(
  capability: LoginEmailConfirmationCapability | null | undefined,
  input: Readonly<{ credentialRef: string; canonicalHost: string; nowMs: number }>,
): capability is LoginEmailConfirmationCapability {
  return Boolean(capability)
    && capability!.credentialRef === input.credentialRef
    && capability!.siteHost === input.canonicalHost.trim().toLowerCase()
    && Date.parse(capability!.expiresAt) > input.nowMs;
}

/** Finite reasons a code is not available or not used; nothing was admitted or submitted. The worker alone reports
 * CLAIM_DEADLINE, CALLBACK_FAILED, PAGE_AMBIGUOUS (not exactly one code field and one submit) and PAGE_CHANGED (the
 * code page did not stay the same page); all others are the API's definite answer. */
export const LOGIN_EMAIL_CONFIRMATION_UNAVAILABLE_REASONS = [
  "PAGE_AMBIGUOUS",
  "PAGE_CHANGED",
  "CAPABILITY_INVALID",
  "LOGIN_INTENT_UNBOUND",
  "MAILBOX_UNBOUND",
  "MAILBOX_UNAVAILABLE",
  "MAIL_AUTH_FAILED",
  "MAIL_POLL_FAILED",
  "NO_FRESH_CODE",
  "AMBIGUOUS_CODE",
  "UNSAFE_MESSAGE",
  "CLAIM_DEADLINE",
  "CALLBACK_FAILED",
] as const;
export type LoginEmailConfirmationUnavailableReason = typeof LOGIN_EMAIL_CONFIRMATION_UNAVAILABLE_REASONS[number];

/** Worker -> API `login-email-confirmation-lease`, BEFORE the wait: the same server-side binding as the wait, plus the
 * one claim renewal that makes room for it (an ordinary CLEAN_LOGIN claim is far shorter than a mail wait). READY
 * carries the renewed claim end so the worker's own deadlines (browser lease, step budget) follow it; the wait then
 * replays the same renewal. */
export type LoginEmailConfirmationLeaseRequest = Readonly<{ workerId: string; loginMutationIntentRef: string }>;
export type LoginEmailConfirmationLeaseResponse =
  | Readonly<{ kind: "READY"; claimExpiresAt: string }>
  | Readonly<{ kind: "UNAVAILABLE"; reason: LoginEmailConfirmationUnavailableReason }>;

export function parseLoginEmailConfirmationLeaseResponse(value: unknown): LoginEmailConfirmationLeaseResponse | null {
  if (!plain(value)) return null;
  const keys = Object.keys(value).sort().join(",");
  if (value.kind === "READY" && keys === "claimExpiresAt,kind" && typeof value.claimExpiresAt === "string"
    && value.claimExpiresAt.length <= 40 && Number.isFinite(Date.parse(value.claimExpiresAt))) {
    return Object.freeze({ kind: "READY", claimExpiresAt: value.claimExpiresAt });
  }
  if (value.kind === "UNAVAILABLE" && keys === "kind,reason"
    && (LOGIN_EMAIL_CONFIRMATION_UNAVAILABLE_REASONS as readonly unknown[]).includes(value.reason)) {
    return Object.freeze({ kind: "UNAVAILABLE", reason: value.reason as LoginEmailConfirmationUnavailableReason });
  }
  return null;
}

/** Worker -> API `login-email-confirmation-wait`. */
export type LoginEmailConfirmationWaitRequest = Readonly<{ workerId: string; loginMutationIntentRef: string; timeoutMs: number }>;
export type LoginEmailConfirmationWaitResponse =
  | Readonly<{ kind: "CODE"; artifactRef: string; code: string }>
  | Readonly<{ kind: "UNAVAILABLE"; reason: LoginEmailConfirmationUnavailableReason }>;

export function parseLoginEmailConfirmationWaitResponse(value: unknown): LoginEmailConfirmationWaitResponse | null {
  if (!plain(value)) return null;
  const keys = Object.keys(value).sort().join(",");
  if (value.kind === "CODE" && keys === "artifactRef,code,kind"
    && typeof value.artifactRef === "string" && LOGIN_EMAIL_CONFIRMATION_ARTIFACT_REF.test(value.artifactRef)
    && typeof value.code === "string" && LOGIN_EMAIL_CONFIRMATION_CODE.test(value.code)) {
    return Object.freeze({ kind: "CODE", artifactRef: value.artifactRef, code: value.code });
  }
  if (value.kind === "UNAVAILABLE" && keys === "kind,reason"
    && (LOGIN_EMAIL_CONFIRMATION_UNAVAILABLE_REASONS as readonly unknown[]).includes(value.reason)) {
    return Object.freeze({ kind: "UNAVAILABLE", reason: value.reason as LoginEmailConfirmationUnavailableReason });
  }
  return null;
}

/** Worker -> API `login-email-confirmation-consumed`: single use, after admission and before the click. */
export type LoginEmailConfirmationConsumeRequest = Readonly<{ workerId: string; artifactRef: string }>;

export const LOGIN_EMAIL_CONFIRMATION_NOT_DISPATCHED_REASONS = ["CONSUME_REFUSED", "PAGE_CHANGED", "CLAIM_DEADLINE", "SUBMIT_AMBIGUOUS"] as const;
export type LoginEmailConfirmationNotDispatchedReason = typeof LOGIN_EMAIL_CONFIRMATION_NOT_DISPATCHED_REASONS[number];

/**
 * Root2966: on UNAVAILABLE / CALLBACK_FAILED only, which confirmation callback failed and how, as one closed token:
 * the stage (LEASE, WAIT or ADMIT) and the HTTP status class (HTTP_4XX, HTTP_5XX), TIMEOUT, TRANSPORT, ANSWER_INVALID (a
 * refused answer shape) or UNKNOWN: 18 values. Never an API code, status number, message, value or stack.
 */
export const LOGIN_EMAIL_CONFIRMATION_CALLBACK_FAILURE = /^(?:LEASE|WAIT|ADMIT)_(?:HTTP_4XX|HTTP_5XX|TIMEOUT|TRANSPORT|ANSWER_INVALID|UNKNOWN)$/u;

/**
 * Root2997: the exact refusal of a failed LEASE / WAIT / ADMIT callback, kept only when it is one of these FIXED static
 * literals, which the reviewed API sources (wait service and context, artifact record, claim renewal, authority admit,
 * mutation admission and its check, approval fence, login-confirmation binder, proof and lease guards) and the pilot
 * callback helper throw on those routes. Exact membership only: anything else is absent. Never a value, message or stack.
 */
export const LOGIN_EMAIL_CONFIRMATION_CALLBACK_REFUSALS = [
  "ACCOUNT_IDENTITY_DISCOVERY_OPERATOR_INVALID", "ACCOUNT_PROOF_ATTEMPT_CONFLICT", "ACCOUNT_PROOF_LINEAGE_INVALID",
  "ACCOUNT_PROOF_SUBJECT_AMBIGUOUS", "ACCOUNT_PROOF_SUBJECT_INVALID", "ACCOUNT_PROOF_WORK_FORBIDDEN",
  "BLOCKING_CHALLENGE", "CURRENT_DISPATCH_EVIDENCE_MISMATCH", "CURRENT_DISPATCH_EVIDENCE_STALE",
  "CURRENT_STRUCTURED_STATE_REQUIRED", "EMAIL_VERIFICATION_ARTIFACT_REF_REQUIRED",
  "EMAIL_VERIFICATION_OWNERSHIP_INVALID", "EMAIL_VERIFICATION_SHAPE_INVALID", "FULFILLMENT_ACCOUNT_BINDING_CONFLICT",
  "FULFILLMENT_ACCOUNT_PROOF_NOT_UNIQUE", "FULFILLMENT_MUTATION_ACTION_INVALID", "FULFILLMENT_MUTATION_CLAIM_STALE",
  "FULFILLMENT_MUTATION_FENCE_INVALID", "FULFILLMENT_MUTATION_STATE_SCOPE_INVALID", "FULFILLMENT_NOT_FOUND",
  "FULFILLMENT_PLANNING_CLAIM_STALE", "FULFILLMENT_PLANNING_FENCE_STALE", "FULFILLMENT_RUN_NOT_FOUND",
  "FULFILLMENT_TARGET_NOT_FOUND", "FULFILLMENT_WORK_NOT_FOUND", "LEASE_FENCE_INVALID", "LEASE_FENCE_MISMATCH",
  "LOGIN_EMAIL_CONFIRMATION_ALREADY_ADMITTED", "LOGIN_EMAIL_CONFIRMATION_ARTIFACT_BINDING_MISMATCH",
  "LOGIN_EMAIL_CONFIRMATION_ARTIFACT_BINDING_MISSING", "LOGIN_EMAIL_CONFIRMATION_ARTIFACT_CLAIM_CONFLICT",
  "LOGIN_EMAIL_CONFIRMATION_ARTIFACT_CONFLICT", "LOGIN_EMAIL_CONFIRMATION_ARTIFACT_INVALID",
  "LOGIN_EMAIL_CONFIRMATION_ARTIFACT_NOT_ISSUED", "LOGIN_EMAIL_CONFIRMATION_ARTIFACT_REF_REQUIRED",
  "LOGIN_EMAIL_CONFIRMATION_ARTIFACT_REUSED", "LOGIN_EMAIL_CONFIRMATION_ARTIFACT_VALUE_MISMATCH",
  "LOGIN_EMAIL_CONFIRMATION_CAPABILITY_INVALID", "LOGIN_EMAIL_CONFIRMATION_CLAIM_DEADLINE",
  "LOGIN_EMAIL_CONFIRMATION_CLAIM_STALE", "LOGIN_EMAIL_CONFIRMATION_LOGIN_INTENT_UNBOUND",
  "LOGIN_EMAIL_CONFIRMATION_MAILBOX_BACKEND_UNAVAILABLE", "LOGIN_EMAIL_CONFIRMATION_OWNERSHIP_INVALID",
  "LOGIN_EMAIL_CONFIRMATION_SHAPE_INVALID", "LOGIN_EMAIL_CONFIRMATION_WORK_ALREADY_SETTLED",
  "LOGIN_EMAIL_CONFIRMATION_WORK_KIND_INVALID", "MUTATION_INTENT_IDEMPOTENCY_CONFLICT",
  "OPERATION_MUTATION_LIMIT_EXCEEDED", "OPERATION_SURFACE_NOT_READY", "OWNERLESS_LIVE_CONVEYOR_RETIRED",
  "PERMISSION_EVIDENCE_REQUIRED", "SITE_MUTATION_POLICY_NOT_ADMITTED", "TASK_AUTH_REFUSED", "TASK_BODY_TOO_LARGE",
  "TASK_CALLBACK_FAILED", "TASK_CLOSED_OR_EXPIRED", "TASK_ROUTE_REFUSED", "TASK_RUN_NOT_BOUND",
  "TASK_WORK_OUTSIDE_SCOPE", "UNRESOLVED_MUTATION_PRESENT", "VNEXT_ACCOUNT_ROUTE_MISMATCH",
  "VNEXT_ACCOUNT_ROUTE_REQUIRED", "VNEXT_ADAPTER_CURRENT_BINDING_INVALID", "VNEXT_ADAPTER_ROUTE_INVALID",
  "VNEXT_CANDIDATE_EMAIL_VERIFICATION_NOT_DECLARED", "VNEXT_CANDIDATE_EMAIL_VERIFICATION_SHAPE_UNSUPPORTED",
  "VNEXT_CANDIDATE_ROUTE_ACTION_REQUIRED", "VNEXT_CANDIDATE_ROUTE_INVALID", "VNEXT_CANDIDATE_ROUTE_REQUIRED",
  "VNEXT_LOGIN_PROOF_ACTION_NOT_PLANNED", "VNEXT_LOGIN_PROOF_BINDING_INVALID", "VNEXT_LOGIN_PROOF_PURPOSE_VIOLATION"
] as const;
export type LoginEmailConfirmationCallbackRefusal = typeof LOGIN_EMAIL_CONFIRMATION_CALLBACK_REFUSALS[number];

/** The listed refusal itself, or null for anything else (exact membership; no prefix, pattern or trimming). */
export function loginEmailConfirmationCallbackRefusal(value: unknown): LoginEmailConfirmationCallbackRefusal | null {
  return typeof value === "string" && (LOGIN_EMAIL_CONFIRMATION_CALLBACK_REFUSALS as readonly string[]).includes(value) ? value as LoginEmailConfirmationCallbackRefusal : null;
}

/**
 * The one finite report a CLEAN_LOGIN fact may carry as `loginEmailConfirmation`, on IDENTITY_DISCOVERY_OBSERVED,
 * CLEAN_LOGIN_COMPLETED or MUTATION_DISPATCH_UNCERTAIN (operation LOGIN_SUBMIT) only.
 * - REQUIRED_NO_CAPABILITY: the post-login page is an e-mail-code page and the claim has no applicable capability.
 * - UNAVAILABLE: the capability applies but no code could be used; nothing was filled, admitted or submitted.
 * - NOT_DISPATCHED: a LOGIN_EMAIL_CONFIRMATION_SUBMIT was admitted but provably never clicked.
 * - SUBMITTED: it was clicked once. dispatch CONFIRMED = the click and settle returned; UNCERTAIN = the click or its
 *   settle threw. codeFormCleared is an observation only and never identity proof.
 */
export type LoginEmailConfirmationReport =
  | Readonly<{ state: "REQUIRED_NO_CAPABILITY" }>
  | Readonly<{ state: "UNAVAILABLE"; reason: LoginEmailConfirmationUnavailableReason; callbackFailure?: string; callbackRefusal?: LoginEmailConfirmationCallbackRefusal }>
  | Readonly<{ state: "NOT_DISPATCHED"; mutationIntentRef: string; reason: LoginEmailConfirmationNotDispatchedReason }>
  | Readonly<{ state: "SUBMITTED"; mutationIntentRef: string; dispatch: "CONFIRMED" | "UNCERTAIN"; codeFormCleared: boolean }>;

/** Strict, closed parse of the fact report; null for anything else. */
export function parseLoginEmailConfirmationReport(value: unknown): LoginEmailConfirmationReport | null {
  if (!plain(value)) return null;
  const keys = Object.keys(value).sort().join(",");
  const ref = (candidate: unknown) => typeof candidate === "string" && OPAQUE_REF.test(candidate);
  if (value.state === "REQUIRED_NO_CAPABILITY" && keys === "state") return Object.freeze({ state: "REQUIRED_NO_CAPABILITY" });
  if (value.state === "UNAVAILABLE" && keys === "reason,state" && (LOGIN_EMAIL_CONFIRMATION_UNAVAILABLE_REASONS as readonly unknown[]).includes(value.reason)) {
    return Object.freeze({ state: "UNAVAILABLE", reason: value.reason as LoginEmailConfirmationUnavailableReason });
  }
  if (value.state === "UNAVAILABLE" && keys === "callbackFailure,reason,state" && value.reason === "CALLBACK_FAILED"
    && typeof value.callbackFailure === "string" && LOGIN_EMAIL_CONFIRMATION_CALLBACK_FAILURE.test(value.callbackFailure)) {
    return Object.freeze({ state: "UNAVAILABLE", reason: "CALLBACK_FAILED", callbackFailure: value.callbackFailure });
  }
  // Root2997: a listed refusal only beside an HTTP-class token (a refusal is an HTTP answer).
  if (value.state === "UNAVAILABLE" && keys === "callbackFailure,callbackRefusal,reason,state" && value.reason === "CALLBACK_FAILED"
    && typeof value.callbackFailure === "string" && LOGIN_EMAIL_CONFIRMATION_CALLBACK_FAILURE.test(value.callbackFailure) && /_HTTP_[45]XX$/u.test(value.callbackFailure)
    && loginEmailConfirmationCallbackRefusal(value.callbackRefusal)) {
    return Object.freeze({ state: "UNAVAILABLE", reason: "CALLBACK_FAILED", callbackFailure: value.callbackFailure, callbackRefusal: value.callbackRefusal as LoginEmailConfirmationCallbackRefusal });
  }
  if (value.state === "NOT_DISPATCHED" && keys === "mutationIntentRef,reason,state" && ref(value.mutationIntentRef)
    && (LOGIN_EMAIL_CONFIRMATION_NOT_DISPATCHED_REASONS as readonly unknown[]).includes(value.reason)) {
    return Object.freeze({ state: "NOT_DISPATCHED", mutationIntentRef: value.mutationIntentRef as string, reason: value.reason as LoginEmailConfirmationNotDispatchedReason });
  }
  if (value.state === "SUBMITTED" && keys === "codeFormCleared,dispatch,mutationIntentRef,state" && ref(value.mutationIntentRef)
    && (value.dispatch === "CONFIRMED" || value.dispatch === "UNCERTAIN") && typeof value.codeFormCleared === "boolean") {
    return Object.freeze({ state: "SUBMITTED", mutationIntentRef: value.mutationIntentRef as string, dispatch: value.dispatch, codeFormCleared: value.codeFormCleared });
  }
  return null;
}
