import { createHmac } from "node:crypto";
import { EMAIL_VERIFICATION_CONSUME_ONLY_CODES, EMAIL_VERIFICATION_TERMINAL_CODES, loginEmailConfirmationCallbackRefusal, type LoginEmailConfirmationCallbackRefusal, type EmailVerificationShape, parseCaptchaApplicationDiagnostic, parseCaptchaVerificationAuthorizationInput, parseCaptchaVerificationAuthorizationResponse, parseCaptchaVerificationSettlementInput, parseCaptchaVerificationSettlementResponse, parseFulfillmentWorkerReceipt, parseLoginEmailConfirmationLeaseResponse, parseLoginEmailConfirmationWaitResponse, type CaptchaApplicationDiagnostic, type LoginEmailConfirmationConsumeRequest, type LoginEmailConfirmationLeaseRequest, type LoginEmailConfirmationLeaseResponse, type LoginEmailConfirmationWaitRequest, type LoginEmailConfirmationWaitResponse, type CaptchaChallengeArtifact, type CaptchaVerificationAuthorizationInput, type CaptchaVerificationAuthorizationResponse, type CaptchaVerificationSettlementInput, type CaptchaVerificationSettlementResponse, type FulfillmentAdvancedCaptchaAuthority, type FulfillmentMutationAdmitRequest, type FulfillmentMutationAdmitResponse, type FulfillmentWorkerReceipt } from "@veriflow/shared";
import type { WorkerConfig } from "./config";
import type { CaptchaProviderCheckpoint } from "./captcha-client";
import type { MailWaitDiagnostic } from "./mail-wait-diagnostic";

export type PlacementFulfillmentCallbackOperation = "claim" | "receipt" | "admit" | "verify-public" | "verify-public-lease" | "plan" | "plan-lease" | "captcha-lease" | "registration-resources-lease" | "registration-resources" | "registration-submitted" | "verification-artifact" | "verification-consumed" | "login-email-confirmation-lease" | "login-email-confirmation-wait" | "login-email-confirmation-consumed" | "captcha-reveal-authorize" | "captcha-reveal-settle" | "captcha-authorize" | "captcha-progress" | "captcha-hydration-bind" | "captcha-hydration-authorize" | "captcha-hydration-settle" | "captcha-verification-authorize" | "captcha-verification-settle" | "captcha-settle" | "semantic-transition";

export type PlacementFulfillmentCallbackObserver = Readonly<{
  begin?(input: { operation: PlacementFulfillmentCallbackOperation; startedAt: string; timeoutMs: number }): void;
  end?(input: { operation: PlacementFulfillmentCallbackOperation; startedAt: string; timeoutMs: number; finishedAt: string; outcome: "SUCCEEDED" | "FAILED" | "TIMED_OUT"; claimExpiresAt?: string }): void;
}>;

export class PlacementFulfillmentApiError extends Error {
  override readonly name = "PlacementFulfillmentApiError";

  constructor(
    readonly operation: PlacementFulfillmentCallbackOperation,
    readonly failureClass: "TRANSIENT" | "DETERMINISTIC",
    readonly code: string,
    readonly status: number | null,
    options?: ErrorOptions,
    /** Root2997: the answer's exact refusal, only when it is a listed login-confirmation callback refusal; else null. */
    readonly refusal: LoginEmailConfirmationCallbackRefusal | null = null,
  ) {
    super(code, options);
  }
}

/** The run's route as the mail wait states it (wave 5b, additive; the server's context.route). */
export type FulfillmentVerificationRoute = "CANDIDATE" | "KNOWN";
/**
 * The verification-artifact answer of the mail wait, as the API sends it. The worker validates every field before it
 * acts (shape, admitted shapes, route); in particular `route` is the additive wave-5b field, and only exactly "KNOWN"
 * selects the legacy completion rule: an absent or malformed value selects the strict CANDIDATE rule (LEAD DECISIONS
 * section 14, R9).
 */
export type FulfillmentVerificationArtifactAnswer =
  /** `diagnostic` (W3, additive): the finite mail-wait diagnostic; the worker revalidates it before it carries it. */
  | Readonly<{ kind: "TIMEOUT"; reason?: string; diagnostic?: MailWaitDiagnostic }>
  | Readonly<{ kind: "URL"; artifactId: string; url: string; admittedShapes?: ReadonlyArray<EmailVerificationShape>; route?: FulfillmentVerificationRoute }>
  | Readonly<{ kind: "OTP"; artifactId: string; otp: string; admittedShapes?: ReadonlyArray<EmailVerificationShape>; route?: FulfillmentVerificationRoute }>;

type CaptchaCallbackTerminal =
  | { authorized: false; dispatch: "BUDGET_EXHAUSTED" }
  | { authorized: false; dispatch: "RECONCILIATION_REQUIRED" };

type CaptchaAuthorizationResponse =
  | {
    authorized: true;
    authorizationRef: string;
    dispatch: "CREATED" | "REPLAY";
    provider: "capmonster" | "capguru" | "rucaptcha";
    captchaBindingHash?: string;
    providerDispatchProof?: "TASK_NOT_CREATED" | "TASK_CREATED" | "UNKNOWN";
    settlementOutcome?: "NOT_DISPATCHED" | "DISPATCH_AMBIGUOUS" | "REJECTED" | "SOLVED";
  }
  | CaptchaCallbackTerminal;

export class PlacementFulfillmentApiRepository {
  constructor(
    private readonly config: Pick<WorkerConfig, "apiBaseUrl" | "callbackToken" | "buildCommit">,
    private readonly observer: PlacementFulfillmentCallbackObserver = {},
  ) {}

  async claim(workRef: string, workerId: string): Promise<any> {
    return this.request(workRef, "claim", {
      workerId,
      workerReleaseSha: this.config.buildCommit,
    });
  }

  async settle(workRef: string, workerId: string, receipt: FulfillmentWorkerReceipt): Promise<any> {
    return this.request(workRef, "receipt", { workerId, receipt: parseFulfillmentWorkerReceipt(receipt) });
  }

  /** For EMAIL_VERIFICATION_SUBMIT the body also carries the issued artifact ref and the transient link or code
   * (verificationValue). That value crosses only this request body: the observer sees the operation and timing, and
   * a refusal surfaces only as a fixed code. */
  async admit(workRef: string, input: FulfillmentMutationAdmitRequest): Promise<FulfillmentMutationAdmitResponse> {
    return this.request(workRef, "admit", input);
  }

  async verify(workRef: string, input: { workerId: string; verification: unknown }): Promise<any> {
    return this.request(workRef, "verify-public", input);
  }

  async renewPublicVerification(workRef: string, input: { workerId: string }): Promise<{ claimExpiresAt: string }> {
    return this.request(workRef, "verify-public-lease", input);
  }

  async plan(workRef: string, input: { workerId: string; pageState: unknown; planType: "GOAL" | "REGISTRATION" | "LOGIN" | "PLACEMENT" | "REPAIR" }): Promise<any> {
    return this.request(workRef, "plan", input);
  }

  async preparePlan(workRef: string, input: { workerId: string; pageState: unknown; planType: "GOAL" | "REGISTRATION" | "LOGIN" | "PLACEMENT" | "REPAIR" }): Promise<{ claimExpiresAt: string }> {
    return this.request(workRef, "plan-lease", input);
  }

  async renewCaptchaClaim(workRef: string, input: { workerId: string }): Promise<{ claimExpiresAt: string; advancedCaptchaAuthority?: FulfillmentAdvancedCaptchaAuthority | null }> {
    return this.request(workRef, "captcha-lease", input);
  }

  async renewRegistrationResourceClaim(workRef: string, input: { workerId: string }): Promise<{ claimExpiresAt: string }> {
    return this.request(workRef, "registration-resources-lease", input);
  }

  async bindRegistrationResources(workRef: string, input: { workerId: string; pageState: unknown }): Promise<any> {
    return this.request(workRef, "registration-resources", input);
  }

  async authorizeCaptchaReveal(workRef: string, input: { workerId: string; pageState: unknown }): Promise<
    | { authorized: true; revealRef: string; dispatch: "CREATED"; hydrationBindingNonce: string }
    | { authorized: true; revealRef: string; dispatch: "REPLAY"; hydrationBindingNonce?: string }
    | { authorized: false; revealRef: string; artifactRef: string; artifact: CaptchaChallengeArtifact; triggerBindingHash?: string; dispatch: "ARTIFACT_READY" }
    | { authorized: false; revealRef: string; hydrationRef?: string; dispatch: "RECONCILIATION_REQUIRED" }
    | { authorized: false; revealRef: string; dispatch: "BUDGET_EXHAUSTED" }
    | CaptchaCallbackTerminal
  > {
    try {
      return await this.request(workRef, "captcha-reveal-authorize", input);
    } catch (error) {
      const terminal = captchaCallbackTerminal(error);
      if (terminal) return terminal;
      throw error;
    }
  }

  async settleCaptchaReveal(workRef: string, input: { workerId: string; revealRef: string; hydrationRef?: string; outcome: "ARTIFACT_READY" | "NO_ARTIFACT" | "UNSUPPORTED" | "DISPATCH_AMBIGUOUS"; diagnosticCode?: string; diagnosticDetails?: Record<string, unknown>; artifact?: CaptchaChallengeArtifact }): Promise<{ settled: true; replay: boolean; artifactRef?: string }> {
    return this.request(workRef, "captcha-reveal-settle", input);
  }

  async authorizeCaptcha(workRef: string, input: { workerId: string; pageState: unknown; artifactRef: string }): Promise<CaptchaAuthorizationResponse> {
    try {
      return await this.request(workRef, "captcha-authorize", input);
    } catch (error) {
      const terminal = captchaCallbackTerminal(error);
      if (terminal) return terminal;
      throw error;
    }
  }

  async recordCaptchaProgress(
    workRef: string,
    input: Readonly<{ workerId: string; authorizationRef: string }> & CaptchaProviderCheckpoint,
    timeoutMs?: number,
  ): Promise<{ recorded: true; replay: boolean } | { recorded: false; dispatch: CaptchaCallbackTerminal["dispatch"] }> {
    try {
      return await this.request(workRef, "captcha-progress", input, timeoutMs);
    } catch (error) {
      const terminal = captchaCallbackTerminal(error);
      if (terminal) return { recorded: false, dispatch: terminal.dispatch };
      throw error;
    }
  }

  async bindCaptchaHydration(workRef: string, input: { workerId: string; revealRef: string; hydrationBindingNonce: string; triggerBindingHash: string; requestFingerprint: string; diagnosticSuffix: string; diagnosticProjection: Record<string, unknown>; sessionCookie?: "fresh-registration" }): Promise<{ bound: true; replay: boolean; bindingRef: string; requestFingerprint: string }> {
    const attestationInput = {
      schemaVersion: "captcha-hydration-bind/v3" as const,
      workRef,
      workerId: input.workerId,
      revealRef: input.revealRef,
      hydrationBindingNonce: input.hydrationBindingNonce,
      triggerBindingHash: input.triggerBindingHash,
      requestFingerprint: input.requestFingerprint,
      diagnosticSuffix: input.diagnosticSuffix,
      diagnosticProjection: input.diagnosticProjection,
      ...(input.sessionCookie ? { sessionCookie: input.sessionCookie } : {}),
    };
    const attestation = `sha256:${createHmac("sha256", this.config.callbackToken).update(stableSerialize(attestationInput)).digest("hex")}`;
    return this.request(workRef, "captcha-hydration-bind", { ...input, attestation });
  }

  async authorizeCaptchaHydration(workRef: string, input: { workerId: string; revealRef: string; bindingRef: string; triggerBindingHash: string; requestFingerprint: string; requestDigest: string; sessionCookie?: "fresh-registration" }, timeoutMs?: number): Promise<any> {
    return this.request(workRef, "captcha-hydration-authorize", input, timeoutMs);
  }

  async settleCaptchaHydration(workRef: string, input: { workerId: string; hydrationRef: string; outcome: "ARTIFACT_PROVEN" | "GRID_PROVEN" | "NO_GRID" | "RESPONSE_REJECTED" | "DISPATCH_AMBIGUOUS" }, timeoutMs?: number): Promise<any> {
    return this.request(workRef, "captcha-hydration-settle", input, timeoutMs);
  }

  async authorizeCaptchaVerification(workRef: string, input: CaptchaVerificationAuthorizationInput, timeoutMs?: number): Promise<CaptchaVerificationAuthorizationResponse> {
    const parsed = parseCaptchaVerificationAuthorizationInput(input);
    return parseCaptchaVerificationAuthorizationResponse(await this.request(workRef, "captcha-verification-authorize", parsed, timeoutMs));
  }

  async settleCaptchaVerification(workRef: string, input: CaptchaVerificationSettlementInput, timeoutMs?: number): Promise<CaptchaVerificationSettlementResponse> {
    const parsed = parseCaptchaVerificationSettlementInput(input);
    const response = parseCaptchaVerificationSettlementResponse(await this.request(workRef, "captcha-verification-settle", parsed, timeoutMs));
    if (response.verificationRef !== parsed.verificationRef || response.outcome !== parsed.outcome) {
      throw new Error("CAPTCHA_VERIFICATION_SETTLEMENT_RESPONSE_INVALID");
    }
    return response;
  }

  async settleCaptcha(workRef: string, input: { workerId: string; authorizationRef: string; outcome: "SOLVED" | "REJECTED" | "DISPATCH_AMBIGUOUS" | "NOT_DISPATCHED"; provider: "capmonster" | "capguru" | "rucaptcha"; taskId?: string; actualUsd?: number; applied?: boolean; diagnosticSuffix?: string; diagnosticProjection?: Record<string, unknown>; applicationDiagnostic?: CaptchaApplicationDiagnostic }): Promise<any> {
    const applicationDiagnostic = input.applicationDiagnostic === undefined ? undefined : parseCaptchaApplicationDiagnostic(input.applicationDiagnostic);
    if (input.outcome === "SOLVED" && applicationDiagnostic) throw new Error("CAPTCHA_SETTLEMENT_INPUT_INVALID");
    return this.request(workRef, "captcha-settle", { ...input, ...(applicationDiagnostic ? { applicationDiagnostic } : {}) });
  }

  async recordSemanticTransition(workRef: string, input: { workerId: string; fromState: unknown; actionId: string; toState: unknown; outcome: "PROGRESS" | "NO_PROGRESS" | "REENTRY" | "BLOCKED" }): Promise<any> {
    return this.request(workRef, "semantic-transition", input);
  }

  async markRegistrationSubmitted(workRef: string, input: { workerId: string; credentialId: string; mutationIntentRef: string }): Promise<any> {
    return this.request(workRef, "registration-submitted", input);
  }

  async waitForVerification(workRef: string, input: { workerId: string; timeoutMs?: number }): Promise<FulfillmentVerificationArtifactAnswer> {
    const timeoutOverrideMs = typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) ? Math.max(1, Math.floor(input.timeoutMs + 15_000)) : undefined;
    return this.request(workRef, "verification-artifact", input, timeoutOverrideMs);
  }

  async consumeVerification(workRef: string, input: { workerId: string; artifactId: string }): Promise<any> {
    return this.request(workRef, "verification-consumed", input);
  }

  /** Root2692: the binding and one claim renewal before the wait; READY carries the renewed claim end. */
  async leaseLoginEmailConfirmation(workRef: string, input: LoginEmailConfirmationLeaseRequest): Promise<LoginEmailConfirmationLeaseResponse> {
    const answer = parseLoginEmailConfirmationLeaseResponse(await this.request(workRef, "login-email-confirmation-lease", input));
    if (!answer) throw new PlacementFulfillmentApiError("login-email-confirmation-lease", "DETERMINISTIC", "LOGIN_EMAIL_CONFIRMATION_ANSWER_INVALID", null);
    return answer;
  }

  /** Root2692: one bounded wait for the login confirmation code from the credential's own bound mailbox, read
   * server-side. The code crosses only this answer; the observer sees the operation and timing only. An answer of any
   * other shape is refused as a fixed code, never echoed. */
  async waitForLoginEmailConfirmation(workRef: string, input: LoginEmailConfirmationWaitRequest): Promise<LoginEmailConfirmationWaitResponse> {
    const answer = parseLoginEmailConfirmationWaitResponse(await this.request(workRef, "login-email-confirmation-wait", input, input.timeoutMs + 15_000));
    if (!answer) throw new PlacementFulfillmentApiError("login-email-confirmation-wait", "DETERMINISTIC", "LOGIN_EMAIL_CONFIRMATION_ANSWER_INVALID", null);
    return answer;
  }

  /** Root2692: single-use consumption of the admitted login confirmation artifact, after admission and before the click. */
  async consumeLoginEmailConfirmation(workRef: string, input: LoginEmailConfirmationConsumeRequest): Promise<{ artifactRef: string; claimed: boolean }> {
    return this.request(workRef, "login-email-confirmation-consumed", input);
  }

  private async request(workRef: string, operation: PlacementFulfillmentCallbackOperation, body: unknown, timeoutOverrideMs?: number) {
    const startedAt = new Date().toISOString();
    const timeoutMs = timeoutOverrideMs === undefined
      ? callbackTimeoutMs(operation)
      : Math.max(1, Math.min(callbackTimeoutMs(operation), Math.floor(timeoutOverrideMs)));
    notifyObserver(() => this.observer.begin?.({ operation, startedAt, timeoutMs }));
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      const response = await fetch(`${this.config.apiBaseUrl}/worker/placement-fulfillments/${encodeURIComponent(workRef)}/${operation}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-worker-token": this.config.callbackToken },
        body: JSON.stringify(body),
        signal,
      });
      if (!response.ok) {
        const body: unknown = await response.json().catch(() => null);
        const code = `API_${response.status}:${safeApiDiagnostic(body, operation)}`;
        throw new PlacementFulfillmentApiError(operation, transientHttpStatus(response.status) ? "TRANSIENT" : "DETERMINISTIC", code, response.status, undefined, listedCallbackRefusal(body));
      }
      const result = await response.json();
      const claimExpiresAt = validClaimExpiresAt(result);
      notifyObserver(() => this.observer.end?.({ operation, startedAt, timeoutMs, finishedAt: new Date().toISOString(), outcome: "SUCCEEDED", ...(claimExpiresAt ? { claimExpiresAt } : {}) }));
      return result;
    } catch (error) {
      const timedOut = signal.aborted && signal.reason instanceof DOMException && signal.reason.name === "TimeoutError";
      notifyObserver(() => this.observer.end?.({ operation, startedAt, timeoutMs, finishedAt: new Date().toISOString(), outcome: timedOut ? "TIMED_OUT" : "FAILED" }));
      if (error instanceof PlacementFulfillmentApiError) throw error;
      const code = timedOut
        ? `API_TIMEOUT:PLACEMENT_FULFILLMENT_${operation.replace(/[^A-Za-z0-9]/gu, "_").toUpperCase()}_TIMED_OUT`
        : `API_TRANSPORT:PLACEMENT_FULFILLMENT_${operation.replace(/[^A-Za-z0-9]/gu, "_").toUpperCase()}_FAILED`;
      throw new PlacementFulfillmentApiError(operation, "TRANSIENT", code, null, { cause: error });
    }
  }
}

function callbackTimeoutMs(operation: PlacementFulfillmentCallbackOperation) {
  if (operation === "plan") return 60_000;
  if (operation === "registration-resources") return 60_000;
  if (operation === "verification-artifact") return 120_000;
  if (operation === "login-email-confirmation-wait") return 135_000;
  return 15_000;
}

function stableSerialize(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableSerialize).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value as Record<string, unknown>).sort((left, right) => left.localeCompare(right)).map((key) => `${JSON.stringify(key)}:${stableSerialize((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function transientHttpStatus(status: number) {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function captchaCallbackTerminal(error: unknown): CaptchaCallbackTerminal | null {
  if (!(error instanceof PlacementFulfillmentApiError) || error.failureClass !== "DETERMINISTIC") return null;
  const diagnostic = error.code.replace(/^API_\d+:/u, "");
  if (diagnostic === "CAPTCHA_BUDGET_EXHAUSTED") return { authorized: false, dispatch: "BUDGET_EXHAUSTED" };
  if (/^CAPTCHA_[A-Z0-9_]*(?:RECONCILIATION_REQUIRED|REQUIRES_RECONCILIATION)$/u.test(diagnostic)) {
    return { authorized: false, dispatch: "RECONCILIATION_REQUIRED" };
  }
  return null;
}

function notifyObserver(notify: () => void) {
  try { notify(); } catch { /* telemetry must never change callback semantics */ }
}

function validClaimExpiresAt(result: unknown) {
  if (!result || typeof result !== "object" || Array.isArray(result) || !("claimExpiresAt" in result)) return null;
  const value = (result as { claimExpiresAt?: unknown }).claimExpiresAt;
  if (typeof value !== "string") return null;
  try { return new Date(value).toISOString() === value ? value : null; }
  catch { return null; }
}

function safeApiDiagnostic(body: unknown, operation: string) {
  const message = body && typeof body === "object" ? (body as { message?: unknown }).message : undefined;
  if (typeof message === "string" && SAFE_API_DIAGNOSTICS.has(message)) return message;
  if (typeof message === "string" && safePrefixedApiDiagnostic(message)) return message;
  return `PLACEMENT_FULFILLMENT_${operation.replace(/[^A-Za-z0-9]/gu, "_").toUpperCase()}_FAILED`;
}

/** Root2997: the pilot callback helper answers `{ code }`, the API `{ message }`; either is kept only by exact membership
 * in the fixed shared list (no prefix or pattern), so an unknown or private-looking answer leaves the refusal absent. */
function listedCallbackRefusal(body: unknown): LoginEmailConfirmationCallbackRefusal | null {
  if (!body || typeof body !== "object") return null;
  return loginEmailConfirmationCallbackRefusal((body as { code?: unknown }).code) ?? loginEmailConfirmationCallbackRefusal((body as { message?: unknown }).message);
}

/**
 * Item 11 (session-less account activation, served names, R8): the fixed HTTP 409 refusals an owner-authorized
 * activation's mail wait, admission or consume answers. Each crosses the transport by its exact name (an explicit list,
 * never a pattern), so the runtime can settle it by name; on an ordinary run the API never answers them.
 */
export const EMAIL_VERIFICATION_ACTIVATION_CODES = Object.freeze(["WAIT_ALREADY_USED", "AUTHORITY_INVALID", "RESERVATION_INVALID", "MAILBOX_CONFLICT", "MAIL_AMBIGUOUS", "MAIL_UNSAFE",
  "MAIL_RECIPIENT_MISMATCH", "MAIL_STALE", "MAIL_UNAVAILABLE", "WINDOW_ENDED", "SUBMIT_ALREADY_USED", "OTP_UNSUPPORTED"].map((suffix) => `EMAIL_VERIFICATION_ACTIVATION_${suffix}`)) as ReadonlyArray<string>;

const SAFE_API_DIAGNOSTICS = new Set([
  ...["INPUT_INVALID", "CONTEXT_INVALID", "SCOPE_INVALID", "ARTIFACT_INVALID", "CLAIM_STALE", "FRESH_REGISTRATION_REQUIRED",
    "MUTATION_PROGRESS", "PROVIDER_PROOF_REQUIRED", "IDEMPOTENCY_CONFLICT", "PARENT_SETTLED", "NOT_FOUND", "SETTLEMENT_CONFLICT",
    "ACCEPTANCE_REQUIRED", "RECONCILIATION_REQUIRED"].map((suffix) => `CAPTCHA_VERIFICATION_${suffix}`),
  "CAPTCHA_REVEAL_DIAGNOSTIC_INVALID",
  "CAPTCHA_APPLICATION_DIAGNOSTIC_INVALID",
  "CAPTCHA_ARTIFACT_READY_REQUIRED", "CAPTCHA_AUTHORIZATION_ARTIFACT_MISMATCH", "CAPTCHA_AUTHORIZATION_CONTEXT_INVALID", "CAPTCHA_AUTHORIZATION_INPUT_INVALID", "CAPTCHA_AUTHORIZATION_NOT_FOUND", "CAPTCHA_AUTHORIZATION_REPLAY_REQUIRES_RECONCILIATION", "CAPTCHA_BUDGET_EXHAUSTED", "CAPTCHA_CLAIM_STALE", "CAPTCHA_NOT_CURRENT", "CAPTCHA_POLICY_BLOCKED", "CAPTCHA_RECONCILIATION_REQUIRED",
  "CAPTCHA_REVEAL_ARTIFACT_BINDING_MISMATCH", "CAPTCHA_REVEAL_ARTIFACT_INVALID", "CAPTCHA_REVEAL_AUTHORIZATION_NOT_FOUND", "CAPTCHA_REVEAL_CONTEXT_INVALID", "CAPTCHA_REVEAL_HYDRATION_NOT_SETTLED", "CAPTCHA_REVEAL_HYDRATION_SCOPE_INVALID", "CAPTCHA_REVEAL_REPLAY_REQUIRES_RECONCILIATION", "CAPTCHA_REVEAL_SCOPE_INVALID", "CAPTCHA_REVEAL_SETTLEMENT_CONFLICT", "CAPTCHA_REVEAL_SETTLEMENT_INPUT_INVALID", "CAPTCHA_REVEAL_SETTLEMENT_REPLAY_REQUIRES_RECONCILIATION",
  "CAPTCHA_SETTLEMENT_CONTEXT_INVALID", "CAPTCHA_SETTLEMENT_COST_INVALID", "CAPTCHA_SETTLEMENT_DISPATCH_STATE_CONFLICT", "CAPTCHA_SETTLEMENT_IDEMPOTENCY_CONFLICT", "CAPTCHA_SETTLEMENT_INPUT_INVALID", "CAPTCHA_SETTLEMENT_OUTCOME_INVALID", "CAPTCHA_SETTLEMENT_PROVIDER_RECEIPT_CONFLICT", "CAPTCHA_SETTLEMENT_SCOPE_INVALID", "CAPTCHA_PROVIDER_CHECKPOINT_AFTER_SETTLEMENT", "CAPTCHA_PROVIDER_CHECKPOINT_CLAIM_STALE", "CAPTCHA_PROVIDER_CHECKPOINT_CONTEXT_INVALID", "CAPTCHA_PROVIDER_CHECKPOINT_IDEMPOTENCY_CONFLICT", "CAPTCHA_PROVIDER_CHECKPOINT_INPUT_INVALID", "CAPTCHA_PROVIDER_CHECKPOINT_ORDER_INVALID", "CAPTCHA_PROVIDER_CHECKPOINT_RECONCILIATION_REQUIRED", "CAPTCHA_PROVIDER_CHECKPOINT_SCOPE_INVALID",
  "CAPTCHA_HYDRATION_AFTER_REVEAL_SETTLED", "CAPTCHA_HYDRATION_ALREADY_DISPATCHED", "CAPTCHA_HYDRATION_ATTESTATION_UNAVAILABLE", "CAPTCHA_HYDRATION_AUTHORIZATION_NOT_FOUND", "CAPTCHA_HYDRATION_BIND_INPUT_INVALID", "CAPTCHA_HYDRATION_BIND_CONTEXT_INVALID", "CAPTCHA_HYDRATION_BIND_SCOPE_INVALID", "CAPTCHA_HYDRATION_BIND_CLAIM_STALE", "CAPTCHA_HYDRATION_BIND_POLICY_MISMATCH", "CAPTCHA_HYDRATION_BIND_MUTATION_PROGRESS", "CAPTCHA_HYDRATION_BIND_ALREADY_DISPATCHED", "CAPTCHA_HYDRATION_BIND_ATTESTATION_INVALID", "CAPTCHA_HYDRATION_BIND_IDEMPOTENCY_CONFLICT", "CAPTCHA_HYDRATION_BIND_NONCE_INVALID", "CAPTCHA_HYDRATION_CONTEXT_INVALID", "CAPTCHA_HYDRATION_FINGERPRINT_INVALID", "CAPTCHA_HYDRATION_INPUT_INVALID", "CAPTCHA_HYDRATION_REPLAY_REQUIRES_RECONCILIATION", "CAPTCHA_HYDRATION_SCOPE_INVALID", "CAPTCHA_HYDRATION_SESSION_COOKIE_MUTATION_PROGRESS", "CAPTCHA_HYDRATION_SESSION_COOKIE_SCOPE_INVALID", "CAPTCHA_HYDRATION_SETTLEMENT_CONFLICT", "CAPTCHA_HYDRATION_SETTLEMENT_INPUT_INVALID",
  "EMAIL_VERIFICATION_ARTIFACT_CONFLICT", "EMAIL_VERIFICATION_ARTIFACT_NOT_ISSUED", "EMAIL_VERIFICATION_CLAIM_STALE", "EMAIL_VERIFICATION_HOST_POLICY_INVALID",
  "EMAIL_VERIFICATION_MAILBOX_INVALID", "EMAIL_VERIFICATION_RESERVATION_INVALID", "EMAIL_VERIFICATION_RESOURCE_NOT_READY", "EMAIL_VERIFICATION_STATE_MISSING", "EMAIL_VERIFICATION_WORK_KIND_INVALID",
  // The durable layer's settlement fence (PG-W5-R1-01): named for operators only. It is deliberately not a terminal code,
  // so the runtime keeps it on its existing retry path and settles nothing new for that work.
  "EMAIL_VERIFICATION_WORK_ALREADY_SETTLED",
  // The fixed refusals of the mail wait, admission and consume (shared lists), which the runtime settles by name.
  ...EMAIL_VERIFICATION_TERMINAL_CODES, ...EMAIL_VERIFICATION_CONSUME_ONLY_CODES,
  // Item 11 (session-less account activation): the activation refusals of the mail wait, admission and consume, as served.
  ...EMAIL_VERIFICATION_ACTIVATION_CODES,
  // Q12 (R6, served names): the account activation/recovery fences the API answers for a work that carries an
  // activation or recovery marker. Named for operators only (an activation's admit refusal names its code); no lane
  // decides on them, and on an ordinary run the API never answers them.
  "ACCOUNT_ACTIVATION_FENCE_INVALID", "ACCOUNT_ACTIVATION_WORK_FORBIDDEN", "ACCOUNT_ACTIVATION_EFFECT_FORBIDDEN",
  "ACCOUNT_RECOVERY_MUTATION_FORBIDDEN", "ACCOUNT_RECOVERY_MAIL_VERIFICATION_FORBIDDEN",
  // Read compatibility (served adapter rows): the KNOWN-route admission refusal for a stored adapter declaration whose
  // certifying run did not prove the presented shape, as served (R8). RECERTIFICATION_REQUIRED is not ported (R1).
  "VNEXT_ADAPTER_EMAIL_VERIFICATION_NOT_PROVEN",
  "FULFILLMENT_EVENT_CONFLICT", "FULFILLMENT_EXECUTION_FENCE_INVALID", "FULFILLMENT_MUTATION_ACTION_INVALID", "FULFILLMENT_MUTATION_CLAIM_STALE",
  "FULFILLMENT_EXECUTION_AUTHORITY_SCOPE_MISMATCH", "FULFILLMENT_WORKER_AUTHORITY_SCOPE_MISMATCH",
  "FULFILLMENT_MUTATION_EFFECT_SCOPE_INVALID", "FULFILLMENT_MUTATION_FENCE_INVALID", "FULFILLMENT_MUTATION_STATE_SCOPE_INVALID", "FULFILLMENT_MUTATION_WORK_KIND_INVALID",
  "FULFILLMENT_NOT_FOUND", "FULFILLMENT_PLANNING_ALREADY_SETTLED", "FULFILLMENT_PLANNING_CLAIM_STALE", "FULFILLMENT_PLANNING_FENCE_STALE",
  "FULFILLMENT_PLANNING_NOT_PREPARED", "FULFILLMENT_PLANNING_OUTCOME_CONFLICT", "FULFILLMENT_PLANNING_POLICY_MISSING", "FULFILLMENT_PLANNING_STATE_SCOPE_INVALID",
  "FULFILLMENT_RECEIPT_SECRET_DETECTED", "FULFILLMENT_RECEIPT_WORK_MISMATCH", "FULFILLMENT_REGISTRATION_CREDENTIAL_COLLISION",
  "EXISTING_ACCOUNT_NOT_CONFIRMED", "FRESH_ACCOUNT_ALLOCATION_LINEAGE_INVALID", "FRESH_ACCOUNT_RESOURCE_LINEAGE_INVALID",
  "FULFILLMENT_PROXY_PROJECT_MISSING", "FULFILLMENT_PROXY_UNAVAILABLE",
  "FULFILLMENT_REGISTRATION_MAILBOX_SECRET_MISSING", "FULFILLMENT_REGISTRATION_SUBMISSION_SCOPE_INVALID", "FULFILLMENT_RUN_NOT_FOUND",
  "FULFILLMENT_SETTLEMENT_CONFLICT", "FULFILLMENT_TARGET_NOT_FOUND", "FULFILLMENT_WORK_ALREADY_CLAIMED", "FULFILLMENT_WORK_CLAIM_STALE",
  "FULFILLMENT_WORK_GENERATION_STALE", "FULFILLMENT_WORK_MAX_AGE_EXCEEDED", "FULFILLMENT_WORK_NOT_FOUND", "FULFILLMENT_WORK_RECOVERY_EXHAUSTED", "FULFILLMENT_WORK_REDUCER_VERSION_STALE",
  "PUBLIC_VERIFICATION_CLAIM_STALE", "PUBLIC_VERIFICATION_SCOPE_MISMATCH", "PUBLIC_VERIFICATION_WORK_KIND_INVALID",
  "REGISTRATION_RESOURCE_PROVIDER_POOL_EXHAUSTED", "REGISTRATION_RESOURCE_NO_CLAIMABLE_MAILBOX", "REGISTRATION_SUBMITTED_ACCOUNT_RECOVERY_REQUIRED",
  "REGISTRATION_PREFILL_READY_REQUIRED", "REGISTRATION_PREFILL_STATE_CONFLICT", "REGISTRATION_PREFILL_STATE_MISSING", "REGISTRATION_PREFILL_STATE_STALE",
  "SEMANTIC_TRANSITION_ACTION_NOT_CURRENT", "SEMANTIC_TRANSITION_IDEMPOTENCY_CONFLICT", "SEMANTIC_TRANSITION_OUTCOME_INVALID", "SEMANTIC_TRANSITION_SCOPE_INVALID",
]);

/** Q12: whether an API diagnostic is on the exact safe list (no prefix or pattern), so a caller may name it. */
export function safeListedPlacementFulfillmentApiDiagnostic(message: string) {
  return SAFE_API_DIAGNOSTICS.has(message);
}

function safePrefixedApiDiagnostic(message: string) {
  const prefix = "VNEXT_CANDIDATE_CANARY_TRACE_INVALID:";
  if (!message.startsWith(prefix)) return false;
  return SAFE_CANDIDATE_TRACE_DIAGNOSTICS.has(message.slice(prefix.length));
}

const SAFE_CANDIDATE_TRACE_DIAGNOSTICS = new Set([
  "candidate-source-invalid",
  "candidate-account-route-drift",
  "candidate-executor-drift",
  ...["registration", "login", "placement"].flatMap((flow) => [
    `candidate-recorded-action-missing:${flow}`,
    `candidate-recorded-route-drift:${flow}`,
    `candidate-route-drift:${flow}`,
  ]),
]);
