import { ConflictException, Inject, Injectable, Optional } from "@nestjs/common";
import type { MailBroker } from "./platform-mail-broker";
import { EMAIL_VERIFICATION_SHAPES, LOGIN_EMAIL_CONFIRMATION_CODE, LOGIN_EMAIL_CONFIRMATION_MAX_WAIT_MS, LOGIN_EMAIL_CONFIRMATION_MIN_WAIT_MS, type EmailVerificationShape, type LoginEmailConfirmationLeaseResponse, type LoginEmailConfirmationUnavailableReason, type LoginEmailConfirmationWaitResponse } from "@veriflow/shared";
import { isActivationVerificationResourceContext, type ActivationVerificationResourceContext, type EmailVerificationRoute, type VerificationResourceContext } from "./platform-email-verification-contract";
import { PRODUCTION_REGISTRATION_MAIL_BROKER } from "./platform-registration-mail-reservation.service";
import { PrismaPlacementFulfillmentRepository } from "./platform-placement-fulfillment-durable";
import { toMailWaitDiagnostic } from "../worker/mail-wait-diagnostic";
import { ProductionImapActivationBackend } from "./production-imap-activation-backend";
import { forgetLoginEmailConfirmationBinding, newLoginEmailConfirmationArtifactRef, rememberLoginEmailConfirmationBinding } from "./login-email-confirmation-binding-store";

export const FULFILLMENT_EMAIL_VERIFICATION_API_WAIT_MS = 90_000 as const;
export const FULFILLMENT_EMAIL_VERIFICATION_MIN_API_WAIT_MS = 5_000 as const;
/** Root2692: the part of the renewed claim kept after the login confirmation wait for admit, consume, click and settle. */
export const LOGIN_EMAIL_CONFIRMATION_POST_WAIT_MS = 60_000 as const;

/** Root2692: the one backend method the login confirmation wait uses (the existing IMAP backend's credential-bound poll). */
export type LoginEmailConfirmationMailbox = Pick<ProductionImapActivationBackend, "pollLoginEmailConfirmation">;

/** Protected worker seam for a JIT mailbox bound to the exact VERIFY_EMAIL
 * work. Verification values never enter Redis or PlatformRunEvent. */
@Injectable()
export class PlatformFulfillmentEmailVerificationService {
  constructor(
    private readonly fulfillments: PrismaPlacementFulfillmentRepository,
    @Inject(PRODUCTION_REGISTRATION_MAIL_BROKER) private readonly broker: MailBroker,
    @Optional() @Inject(ProductionImapActivationBackend) private readonly loginMailbox?: LoginEmailConfirmationMailbox,
  ) {}

  /**
   * Root2692 login-email-confirmation/v1: one bounded wait for the code a site e-mailed right after the bound
   * credential's own LOGIN_SUBMIT, read server-side from that credential's own EmailAccount through the existing IMAP
   * backend (no registration reservation or lineage). Every definite answer is HTTP 200: CODE with the artifact id and
   * the transient code, or UNAVAILABLE with a finite reason. The code is returned to the worker only; the durable record
   * holds the artifact id, never the code, and nothing here logs it.
   */
  async leaseLoginEmailConfirmation(input: { workRef: string; workerId: string; loginMutationIntentRef: unknown }): Promise<LoginEmailConfirmationLeaseResponse> {
    // Root2692 integration: the wait's own binding and its one idempotent claim renewal, without any mailbox poll, so
    // the worker can extend its deadlines BEFORE it blocks on the wait. The later wait replays the same renewal.
    const context = await this.fulfillments.loginEmailConfirmationWaitContext(input.workRef, input.workerId, input.loginMutationIntentRef);
    if (context.kind === "UNAVAILABLE") return Object.freeze({ kind: "UNAVAILABLE" as const, reason: context.reason });
    return Object.freeze({ kind: "READY" as const, claimExpiresAt: context.claimExpiresAt });
  }

  async waitLoginEmailConfirmation(input: { workRef: string; workerId: string; loginMutationIntentRef: unknown; timeoutMs?: unknown }): Promise<LoginEmailConfirmationWaitResponse> {
    const context = await this.fulfillments.loginEmailConfirmationWaitContext(input.workRef, input.workerId, input.loginMutationIntentRef);
    if (context.kind === "UNAVAILABLE") return loginUnavailable(context.reason);
    const requested = typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) ? Math.floor(input.timeoutMs) : LOGIN_EMAIL_CONFIRMATION_MAX_WAIT_MS;
    const budgetMs = context.waitBudgetMs - LOGIN_EMAIL_CONFIRMATION_POST_WAIT_MS;
    // The claim cannot hold even the backend's shortest wait plus the steps after it: not a mail answer (the worker
    // states CLAIM_DEADLINE itself), so a 409 and no poll.
    if (budgetMs < LOGIN_EMAIL_CONFIRMATION_MIN_WAIT_MS) throw new ConflictException("LOGIN_EMAIL_CONFIRMATION_CLAIM_DEADLINE");
    const timeoutMs = Math.min(budgetMs, Math.max(LOGIN_EMAIL_CONFIRMATION_MIN_WAIT_MS, Math.min(LOGIN_EMAIL_CONFIRMATION_MAX_WAIT_MS, requested)));
    if (!this.loginMailbox) throw new ConflictException("LOGIN_EMAIL_CONFIRMATION_MAILBOX_BACKEND_UNAVAILABLE");
    const polled = await this.loginMailbox.pollLoginEmailConfirmation({
      emailAccountId: context.emailAccountId, recipient: context.recipient, siteHost: context.siteHost, since: context.since, timeoutMs,
    }).catch(() => Object.freeze({ kind: "UNAVAILABLE" as const, reason: "MAIL_POLL_FAILED" as const }));
    if (polled.kind === "UNAVAILABLE") return loginUnavailable(polled.reason);
    if (typeof polled.code !== "string" || !LOGIN_EMAIL_CONFIRMATION_CODE.test(polled.code)) return loginUnavailable("UNSAFE_MESSAGE");
    if (!(polled.receivedAt instanceof Date) || !Number.isFinite(polled.receivedAt.getTime()) || polled.receivedAt.getTime() < context.since.getTime()) return loginUnavailable("NO_FRESH_CODE");
    // Root2722: an unpredictable reference, never derived from the code; the code is bound to it in this process only,
    // until the earlier of the renewed claim end and the capability expiry. An ISSUED record that fails or answers
    // UNAVAILABLE leaves no binding behind.
    const artifactRef = newLoginEmailConfirmationArtifactRef();
    const expiresAtMs = Math.min(Date.parse(context.claimExpiresAt), context.capabilityExpiresAtMs);
    if (!(expiresAtMs > context.nowMs)) throw new ConflictException("LOGIN_EMAIL_CONFIRMATION_CLAIM_DEADLINE");
    rememberLoginEmailConfirmationBinding(artifactRef, {
      code: polled.code, runId: context.runId, workRef: input.workRef, fulfillmentRef: context.fulfillmentRef, siteId: context.siteId,
      credentialRef: context.credentialRef, emailAccountId: context.emailAccountId, loginMutationIntentRef: context.loginMutationIntentRef, expiresAtMs,
    }, context.nowMs);
    let issued: Awaited<ReturnType<PrismaPlacementFulfillmentRepository["recordLoginEmailConfirmationArtifactIssued"]>>;
    try {
      issued = await this.fulfillments.recordLoginEmailConfirmationArtifactIssued(input.workRef, input.workerId, context.loginMutationIntentRef, artifactRef);
    } catch (error) {
      forgetLoginEmailConfirmationBinding(artifactRef);
      throw error;
    }
    if (issued.kind === "UNAVAILABLE") {
      forgetLoginEmailConfirmationBinding(artifactRef);
      return loginUnavailable(issued.reason);
    }
    return Object.freeze({ kind: "CODE" as const, artifactRef, code: polled.code });
  }

  /** Root2692: single use of the admitted login confirmation artifact, after admission and before the one click. */
  async consumeLoginEmailConfirmation(input: { workRef: string; workerId: string; artifactRef: unknown }) {
    const claim = await this.fulfillments.claimLoginEmailConfirmationArtifact(input.workRef, input.workerId, input.artifactRef);
    return Object.freeze({ artifactRef: claim.artifactRef, claimed: claim.claimed });
  }

  async wait(input: { workRef: string; workerId: string; timeoutMs?: number }) {
    const rawContext = await this.fulfillments.verificationResourceContext(input.workRef, input.workerId);
    // Item 11 (ACTIVATION_ONLY, ESG-08): an owner-authorized activation is entered only by its own context field, and
    // before the ordinary context handling below; an ordinary context never carries it, so this path is unchanged.
    if (isActivationVerificationResourceContext(rawContext)) return this.waitActivation(input, rawContext);
    const context = waitContext(rawContext);
    // A route that admits no shape for this run (an undeclared candidate) gets a deterministic answer before any
    // poll, so no mail value can ever reach the worker for it (D6). KNOWN admits no shape only under a stored served
    // declaration that proved none (decision Q8), and answers with that refusal's own served name.
    if (!context.admittedShapes.length) throw new ConflictException(context.route === "KNOWN" ? "VNEXT_ADAPTER_EMAIL_VERIFICATION_NOT_PROVEN" : "VNEXT_CANDIDATE_EMAIL_VERIFICATION_NOT_DECLARED");
    // A wait never outlives the reservation it waits through: nothing can arrive after its end, and the end is a
    // definite answer the run stops on, not a timeout that invites another retry. Inside the last minimum wait the
    // reservation has ended for waiting, because the mailbox backend refuses a shorter wait.
    const remainingMs = context.reservationUsableUntil.getTime() - Date.now();
    if (remainingMs < FULFILLMENT_EMAIL_VERIFICATION_MIN_API_WAIT_MS) throw new ConflictException("EMAIL_VERIFICATION_RESERVATION_ENDED");
    await this.broker.restoreMailboxReservation?.({ reservationId: context.brokerReservationId, runId: context.executionOperationHash, siteId: context.siteId, recipient: context.recipient, mailboxId: context.mailboxId, since: context.since, allowedHosts: context.allowedHosts });
    const requestedTimeoutMs = Number.isFinite(input.timeoutMs) ? Math.floor(input.timeoutMs!) : FULFILLMENT_EMAIL_VERIFICATION_API_WAIT_MS;
    const timeoutMs = Math.min(remainingMs, Math.max(FULFILLMENT_EMAIL_VERIFICATION_MIN_API_WAIT_MS, Math.min(FULFILLMENT_EMAIL_VERIFICATION_API_WAIT_MS, requestedTimeoutMs)));
    // The wait polls through the context's own reservation on every route (D2): its lifecycle, site domain, hosts,
    // freshness bound and recipient, never "the mailbox's newest ACTIVE lifecycle".
    // The candidate route classifies with the candidate-route rules (one candidate, noise is "no message yet", no
    // same-site unwrapping, evidenced links only) and answers mail it cannot use with a deterministic 409. KNOWN keeps
    // today's classification and error paths (A4).
    const candidateRoute = context.route === "CANDIDATE";
    const artifact = await this.broker.waitForVerification({
      runId: context.executionOperationHash,
      reservationId: context.brokerReservationId,
      timeoutMs,
      reservationLifecycleId: context.reservationLifecycleId,
      domain: context.domain,
      allowedHosts: context.allowedHosts,
      since: context.since,
      recipient: context.recipient,
      strictCandidateRules: candidateRoute,
    }).catch((error: unknown) => { throw candidateRoute ? candidateMailRefusal(error) : error; });
    // W3 (additive): the finite mail-wait diagnostic, validated against the allowlist once more at the HTTP boundary,
    // travels next to the unchanged `reason`; a broker that states none answers exactly as before. F7 (documented, not
    // changed): on the KNOWN route a mail refusal still surfaces as a non-HTTP error (500), which the worker retries.
    if (artifact.kind === "timeout") return Object.freeze({ kind: "TIMEOUT" as const, ...(artifact.reason ? { reason: artifact.reason } : {}), ...(artifact.diagnostic !== undefined ? { diagnostic: toMailWaitDiagnostic(artifact.diagnostic) } : {}) });
    // An artifact of a shape the route cannot admit is neither issued nor returned: the worker never holds a code it
    // could type, or a link it could open, without an admission that can follow (D6). On KNOWN that is a shape the
    // stored served declaration did not prove (decision Q8).
    if (!context.admittedShapes.includes(artifact.kind === "otp" ? "OTP" : "MAGIC_LINK")) throw new ConflictException(context.route === "KNOWN" ? "VNEXT_ADAPTER_EMAIL_VERIFICATION_NOT_PROVEN" : "VNEXT_CANDIDATE_EMAIL_VERIFICATION_SHAPE_UNSUPPORTED");
    await this.fulfillments.recordVerificationArtifactIssued(input.workRef, input.workerId, artifact.artifactId, artifact.kind === "otp" ? "OTP" : "URL");
    // The issued answer states the shapes the route admits, so the worker can check them again before any page action
    // (defence in depth behind the refusal above). A frozen snapshot of the validated context list, never a reference.
    // It also states the server's own route (additive; wave 5b, LEAD DECISIONS 14): the worker keeps the legacy
    // confirmation-effect rule only for exactly "KNOWN" and applies the strict observer to anything else, including an
    // answer without the field. The value is the validated context route, never anything the worker sent.
    return Object.freeze({ kind: artifact.kind === "otp" ? "OTP" as const : "URL" as const, artifactId: artifact.artifactId, ...(artifact.kind === "otp" ? { otp: artifact.otp } : { url: artifact.url }), admittedShapes: context.admittedShapes, route: context.route });
  }

  /**
   * Item 11 (ACTIVATION_ONLY): the one mail wait of an owner-authorized activation. It is claimed atomically, with the
   * whole authority re-checked in the same transaction, before any mailbox is read; a repeat is refused by the claim.
   * The poll reads through exactly the record's bound lifecycle and domain (the broker forwards the binding; the backend
   * refuses a poll with both or neither binding), never past the record's expiry, as one bounded wait classified by the
   * run's route as every other wait is (decision Q10). Only a link is admitted: a code is refused before anything is recorded. Every
   * mail failure is a fixed, value-free code. The answer has main's URL shape with MAGIC_LINK and the run's own route
   * (RULINGS.md section 4: the route is decided as for any run), read from the server-side context, never the worker.
   */
  private async waitActivation(input: { workRef: string; workerId: string; timeoutMs?: number }, preclaim: ActivationVerificationResourceContext) {
    // The route is checked before the claim, so a context that cannot state one never spends the record's one wait.
    const preclaimRoute = Object.freeze({ route: activationRoute(preclaim), stated: (preclaim as { route?: unknown }).route });
    const claimed: unknown = await this.fulfillments.claimActivationMailWait(input.workRef, input.workerId);
    const context = activationWaitContext(claimed, preclaim.activation, preclaimRoute);
    // The window is the record's own expiry: nothing is waited for after it, and inside the backend's minimum wait the
    // window has ended (a definite answer, not a timeout that invites a retry).
    const remainingMs = context.usableUntilMs - Date.now();
    if (remainingMs < FULFILLMENT_EMAIL_VERIFICATION_MIN_API_WAIT_MS) throw new ConflictException("EMAIL_VERIFICATION_ACTIVATION_WINDOW_ENDED");
    // Without a restore the binding cannot reach the poll, so there is no activation wait (EQUIVALENT_STRICTER_GUARD).
    if (!this.broker.restoreMailboxReservation) throw new ConflictException("EMAIL_VERIFICATION_ACTIVATION_RESERVATION_INVALID");
    const mailFailure = (error: unknown) => new ConflictException(activationMailFailureCode(error));
    await this.broker.restoreMailboxReservation({
      reservationId: context.brokerReservationId, runId: context.executionOperationHash, siteId: context.siteId, recipient: context.recipient,
      mailboxId: context.mailboxId, since: context.since, allowedHosts: context.allowedHosts,
      binding: { lifecycleId: context.reservationLifecycleId, domain: context.domain },
    }).catch((error: unknown) => { throw mailFailure(error); });
    const requestedTimeoutMs = Number.isFinite(input.timeoutMs) ? Math.floor(input.timeoutMs!) : FULFILLMENT_EMAIL_VERIFICATION_API_WAIT_MS;
    const timeoutMs = Math.min(remainingMs, Math.max(FULFILLMENT_EMAIL_VERIFICATION_MIN_API_WAIT_MS, Math.min(FULFILLMENT_EMAIL_VERIFICATION_API_WAIT_MS, requestedTimeoutMs)));
    // The activation's binding travels with the restored reservation. The wait does not add the ordinary reservation
    // binding (reservationLifecycleId/domain): the backend would refuse a poll carrying both.
    // Classification by the run's route (decision Q10), as main's ordinary wait and the served activation: the candidate
    // route keeps the strict candidate-route rules (main's newer guard), KNOWN keeps main's KNOWN classification. Either
    // way the only host is the activation's domain, the binding, the single claimed wait, the record's expiry and the
    // fixed codes hold, and only a link is issued.
    const artifact = await this.broker.waitForVerification({
      runId: context.executionOperationHash,
      reservationId: context.brokerReservationId,
      timeoutMs,
      allowedHosts: [context.domain],
      since: context.since,
      recipient: context.recipient,
      strictCandidateRules: context.route === "CANDIDATE",
    }).catch((error: unknown) => { throw mailFailure(error); });
    if (artifact.kind === "timeout") return Object.freeze({ kind: "TIMEOUT" as const, ...(artifact.reason ? { reason: artifact.reason } : {}), ...(artifact.diagnostic !== undefined ? { diagnostic: toMailWaitDiagnostic(artifact.diagnostic) } : {}) });
    // An activation takes a link only: a code is neither recorded nor handed to the worker.
    if (artifact.kind === "otp") throw new ConflictException("EMAIL_VERIFICATION_ACTIVATION_OTP_UNSUPPORTED");
    await this.fulfillments.recordVerificationArtifactIssued(input.workRef, input.workerId, artifact.artifactId, "URL");
    return Object.freeze({ kind: "URL" as const, artifactId: artifact.artifactId, url: artifact.url, admittedShapes: ACTIVATION_ADMITTED_SHAPES, route: context.route });
  }

  /** Records that the worker is about to dispatch an artifact claimed for this work. Single use is the durable claim;
   * the broker's in-process map is bookkeeping, and consume never restores an artifact into it (restoring would turn
   * a consumed entry back into an unconsumed one). */
  async consume(input: { workRef: string; workerId: string; artifactId: string }) {
    const context = await this.fulfillments.verificationResourceContext(input.workRef, input.workerId);
    const claim = await this.fulfillments.claimVerificationArtifact(input.workRef, input.workerId, input.artifactId);
    if (claim.claimed) {
      // After an API restart, or with the wait served by another instance, the in-process entry is simply absent:
      // that is not reuse. A genuine reuse or a run-binding failure still surfaces.
      await this.broker.consumeVerificationArtifact({ runId: context.executionOperationHash, artifactId: input.artifactId })
        .catch((error: unknown) => { if (!(error instanceof Error && error.message === "verification_artifact_not_in_process")) throw error; });
    }
    return Object.freeze({ artifactRef: input.artifactId, consumed: true as const });
  }
}

function loginUnavailable(reason: LoginEmailConfirmationUnavailableReason): LoginEmailConfirmationWaitResponse {
  return Object.freeze({ kind: "UNAVAILABLE" as const, reason });
}

type WaitContext = Pick<VerificationResourceContext, "executionOperationHash" | "brokerReservationId" | "reservationLifecycleId" | "siteId" | "mailboxId" | "recipient" | "since" | "allowedHosts" | "domain" | "admittedShapes" | "route" | "reservationUsableUntil">;

/** The fields of the verification resource context the mail wait relies on, checked at run time: a context that lacks
 * its own reservation's lifecycle or site domain cannot bind the poll (D2), and one without a valid admitted-shape list
 * cannot gate the value (D6), one without a known route cannot pick the classification, and one without a valid end
 * cannot cap the wait, so the wait refuses before it polls. */
function waitContext(context: Partial<VerificationResourceContext>): WaitContext {
  const invalid = () => new ConflictException("EMAIL_VERIFICATION_RESERVATION_INVALID");
  const { executionOperationHash, brokerReservationId, reservationLifecycleId, siteId, mailboxId, recipient, since, allowedHosts } = context;
  const domain = typeof context.domain === "string" ? context.domain.trim().toLowerCase() : "";
  if (!executionOperationHash || !brokerReservationId || !reservationLifecycleId || !siteId || !mailboxId || !recipient) throw invalid();
  if (!(since instanceof Date) || !Array.isArray(allowedHosts) || !allowedHosts.length) throw invalid();
  if (!domain || !allowedHosts.some((host) => host.trim().toLowerCase() === domain)) throw invalid();
  const shapes: ReadonlyArray<string> = EMAIL_VERIFICATION_SHAPES;
  if (!Array.isArray(context.admittedShapes) || context.admittedShapes.some((shape) => !shapes.includes(shape))) throw invalid();
  const admittedShapes: ReadonlyArray<EmailVerificationShape> = Object.freeze([...context.admittedShapes]);
  if (context.route !== "CANDIDATE" && context.route !== "KNOWN") throw invalid();
  const reservationUsableUntil = context.reservationUsableUntil;
  if (!(reservationUsableUntil instanceof Date) || !Number.isFinite(reservationUsableUntil.getTime())) throw invalid();
  return { executionOperationHash, brokerReservationId, reservationLifecycleId, siteId, mailboxId, recipient, since, allowedHosts, domain, admittedShapes, route: context.route, reservationUsableUntil };
}

/** Item 11: the one shape an activation admits (a session-less magic link), on either route. */
const ACTIVATION_ADMITTED_SHAPES: ReadonlyArray<EmailVerificationShape> = Object.freeze(["MAGIC_LINK"] as const);

type ActivationWaitContext = Readonly<{
  executionOperationHash: string; brokerReservationId: string; reservationLifecycleId: string; siteId: string; mailboxId: string; recipient: string;
  since: Date; allowedHosts: string[]; domain: string; usableUntilMs: number; route: EmailVerificationRoute;
}>;

/** The activation context's route: CANDIDATE or KNOWN, as main decides it for the run (emailVerificationRouteOfRun).
 * A context that states none (the served build's harness, which predates the field) is CANDIDATE, the strict default
 * the worker also applies to anything that is not exactly KNOWN; any other value is refused. */
function activationRoute(context: { route?: unknown }): EmailVerificationRoute {
  if (context.route === undefined) return "CANDIDATE";
  if (context.route !== "CANDIDATE" && context.route !== "KNOWN") throw new ConflictException("EMAIL_VERIFICATION_ACTIVATION_RESERVATION_INVALID");
  return context.route;
}

/** The claimed activation context, checked at run time before anything is restored or polled. `reservationUsableUntil`
 * is the record's expiry: a Date from the repository, an ISO string on the served build (ESG-08); both are read. The
 * claim must name the same authorization and state the same route as the context that selected this path, its domain
 * must be one of the receipt's hosts, and a stated shape list must be the activation's own (EQUIVALENT_STRICTER_GUARD). */
function activationWaitContext(raw: unknown, preclaim: ActivationVerificationResourceContext["activation"], preclaimRoute: Readonly<{ route: EmailVerificationRoute; stated: unknown }>): ActivationWaitContext {
  const invalid = () => new ConflictException("EMAIL_VERIFICATION_ACTIVATION_RESERVATION_INVALID");
  if (!raw || typeof raw !== "object") throw invalid();
  const context = raw as Partial<Record<keyof ActivationVerificationResourceContext, unknown>>;
  const activation = context.activation as Partial<ActivationVerificationResourceContext["activation"]> | null | undefined;
  if (!activation || typeof activation !== "object" || typeof activation.authorizationId !== "string" || !activation.authorizationId || activation.authorizationId !== preclaim.authorizationId) throw invalid();
  const domain = typeof activation.domain === "string" ? activation.domain : "";
  if (!domain || domain !== domain.trim().toLowerCase()) throw invalid();
  const text = (value: unknown) => typeof value === "string" && value.length > 0 ? value : null;
  const executionOperationHash = text(context.executionOperationHash), brokerReservationId = text(context.brokerReservationId), reservationLifecycleId = text(context.reservationLifecycleId);
  const siteId = text(context.siteId), mailboxId = text(context.mailboxId), recipient = text(context.recipient);
  if (!executionOperationHash || !brokerReservationId || !reservationLifecycleId || !siteId || !mailboxId || !recipient) throw invalid();
  const since = context.since;
  if (!(since instanceof Date) || !Number.isFinite(since.getTime())) throw invalid();
  const allowedHosts = context.allowedHosts;
  if (!Array.isArray(allowedHosts) || !allowedHosts.length || allowedHosts.some((host) => typeof host !== "string") || !allowedHosts.includes(domain)) throw invalid();
  // The claimed route must be exactly the pre-claim one (both stated and equal, or both absent).
  const route = activationRoute(context);
  if (context.route !== preclaimRoute.stated || route !== preclaimRoute.route) throw invalid();
  if (context.admittedShapes !== undefined && (!Array.isArray(context.admittedShapes) || !context.admittedShapes.includes("MAGIC_LINK") || context.admittedShapes.some((shape) => shape !== "MAGIC_LINK"))) throw invalid();
  const until = context.reservationUsableUntil;
  const usableUntilMs = until instanceof Date ? until.getTime() : typeof until === "string" ? Date.parse(until) : Number.NaN;
  if (!Number.isFinite(usableUntilMs)) throw invalid();
  return Object.freeze({ executionOperationHash, brokerReservationId, reservationLifecycleId, siteId, mailboxId, recipient, since, allowedHosts: [...allowedHosts as string[]], domain, usableUntilMs, route });
}

/** Item 11 (served): a fixed, value-free code for a failed activation mail read. Broker and backend messages are matched,
 * never passed on. main's broker refuses a wait that does not fit its reservation as EMAIL_VERIFICATION_RESERVATION_INVALID;
 * that is the activation's reservation failure too (an addition to the served list). */
export function activationMailFailureCode(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  if (/production_imap_ambiguous/u.test(message)) return "EMAIL_VERIFICATION_ACTIVATION_MAIL_AMBIGUOUS";
  if (/production_imap_unsafe_message|verification_url_host_invalid|verification_redirect_invalid|verification_url_invalid/u.test(message)) return "EMAIL_VERIFICATION_ACTIVATION_MAIL_UNSAFE";
  if (/production_imap_recipient_mismatch|mailbox_recipient_binding_invalid/u.test(message)) return "EMAIL_VERIFICATION_ACTIVATION_MAIL_RECIPIENT_MISMATCH";
  if (/verification_message_stale/u.test(message)) return "EMAIL_VERIFICATION_ACTIVATION_MAIL_STALE";
  if (/production_imap_activation_binding_invalid|production_imap_domain_binding_invalid|production_imap_mailbox_binding_invalid|mailbox_run_binding_invalid|mailbox_restore_invalid|EMAIL_VERIFICATION_RESERVATION_INVALID/u.test(message)) {
    return "EMAIL_VERIFICATION_ACTIVATION_RESERVATION_INVALID";
  }
  return "EMAIL_VERIFICATION_ACTIVATION_MAIL_UNAVAILABLE";
}

/** Candidate route: mail the reservation cannot use is a deterministic answer, never a 500 that loops. Nothing is
 * issued, and the answer carries no value. Transport, IMAP and binding failures keep their current paths. */
const CANDIDATE_MAIL_REFUSALS: ReadonlyMap<string, "EMAIL_VERIFICATION_MAIL_AMBIGUOUS" | "EMAIL_VERIFICATION_MAIL_REJECTED"> = new Map([
  ["production_imap_ambiguous", "EMAIL_VERIFICATION_MAIL_AMBIGUOUS"],
  ["production_imap_unsafe_message", "EMAIL_VERIFICATION_MAIL_REJECTED"],
  ["production_imap_recipient_mismatch", "EMAIL_VERIFICATION_MAIL_REJECTED"],
  ["mailbox_recipient_binding_invalid", "EMAIL_VERIFICATION_MAIL_REJECTED"],
  ["verification_message_stale", "EMAIL_VERIFICATION_MAIL_REJECTED"],
  ["verification_url_invalid", "EMAIL_VERIFICATION_MAIL_REJECTED"],
  ["verification_url_host_invalid", "EMAIL_VERIFICATION_MAIL_REJECTED"],
  ["verification_redirect_invalid", "EMAIL_VERIFICATION_MAIL_REJECTED"],
]);

function candidateMailRefusal(error: unknown) {
  const code = error instanceof Error ? CANDIDATE_MAIL_REFUSALS.get(error.message) : undefined;
  return code ? new ConflictException(code) : error;
}
